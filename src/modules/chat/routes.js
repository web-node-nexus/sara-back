const express = require('express');
const { z } = require('zod');
const { query, withTransaction } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { sendChatPush } = require('../../services/pushNotifications');
const { publishChatMessage } = require('../../services/chatLiveEvents');
const {
  isUserSupportBlocked,
  getSupportBlock,
} = require('../../services/supportBlocks');
const { getAppSettings, supportPublicConfig } = require('../../services/appSettings');
const {
  ensureChatFeatureSchema,
  isValidReactionEmoji,
  reactionsByMessage,
  findReplyTarget,
  findMessageThread,
  setMessageReaction,
} = require('../../services/chatMessages');
const {
  MAX_LENGTH: WELCOME_MAX_LENGTH,
  getSupportWelcome,
  updateSupportWelcome,
  insertWelcomeIfFirstMessage,
} = require('../../services/supportWelcome');
const {
  DELETED_TEXT,
  canDeleteForEveryone,
  deleteChatMessage,
} = require('../../services/chatDeletion');

const router = express.Router();

function canAccessThread(threadUserId, user) {
  if (user.role === 'admin' || user.role === 'provider') return true;
  return Number(threadUserId) === Number(user.id);
}

/** Double tick: the other side's app is online and has received the messages. */
async function markIncomingDelivered(user) {
  if (user.role === 'player') {
    await query(
      `UPDATE chat_messages m
       JOIN chat_threads t ON t.id = m.thread_id
       SET m.status = 'delivered'
       WHERE t.user_id = :userId
         AND m.sender_role = 'provider'
         AND m.status = 'sent'`,
      { userId: user.id }
    );
    return;
  }
  await query(
    `UPDATE chat_messages
     SET status = 'delivered'
     WHERE sender_role = 'user'
       AND status = 'sent'`
  );
}

function shapeMessage(row, reactions, viewerId) {
  const {
    replyId,
    replySender,
    replyText,
    replyAttachmentKind,
    replyAttachmentName,
    replyDeletedAt,
    callId,
    callOutcome,
    callDurationSec,
    isAuto,
    deletedAt,
    ...message
  } = row;
  const deleted = !!deletedAt;
  if (deleted) {
    return {
      ...message,
      text: '',
      attachmentKind: null,
      attachmentName: null,
      attachmentUri: null,
      attachmentDurationMs: null,
      auto: !!isAuto,
      deleted: true,
      canDeleteForEveryone: false,
      call: null,
      replyTo: null,
      reactions: [],
    };
  }
  return {
    ...message,
    auto: !!isAuto,
    deleted: false,
    canDeleteForEveryone: canDeleteForEveryone(
      { kind: message.kind, senderId: message.senderId, deletedAt },
      viewerId
    ),
    call:
      message.kind === 'call'
        ? {
            callId,
            outcome: callOutcome || 'completed',
            durationSec: callDurationSec == null ? null : Number(callDurationSec),
          }
        : null,
    replyTo: replyId
      ? {
          id: replyId,
          sender: replySender,
          text: replyDeletedAt ? DELETED_TEXT : replyText || '',
          attachmentKind: replyDeletedAt ? null : replyAttachmentKind || null,
          attachmentName: replyDeletedAt ? null : replyAttachmentName || null,
          deleted: !!replyDeletedAt,
        }
      : null,
    reactions: reactions || [],
  };
}

function clipPreview(value) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length > 180) text = `${text.slice(0, 179)}…`;
  while (text && Buffer.byteLength(text, 'utf8') > 240) {
    text = text.slice(0, -1);
  }
  return text;
}

function isPreviewTooLong(err) {
  return err && (err.code === 'ER_DATA_TOO_LONG' || err.errno === 1406);
}

async function updateThreadAfterMessage(conn, sql, params) {
  try {
    await conn.execute(sql, params);
  } catch (err) {
    if (!isPreviewTooLong(err)) throw err;
    await conn.execute(sql, { ...params, preview: 'Message' });
  }
}

async function rejectIfPlayerSupportOff(req, res, next) {
  try {
    if (req.user?.role !== 'player') return next();
    const settings = await getAppSettings();
    if (supportPublicConfig(settings).supportChat) return next();
    return res.status(403).json({
      ok: false,
      error: 'SUPPORT_CHAT_OFF',
      message: 'Support chat is currently unavailable',
    });
  } catch (err) {
    next(err);
  }
}

async function getAllProviderIds() {
  const rows = await query(
    `SELECT id FROM users
     WHERE role = 'provider' AND status = 'active'`
  );
  return rows.map((r) => r.id);
}

async function notifyProviders(providerIds, payload) {
  await Promise.all(
    providerIds.map((id) =>
      sendChatPush({
        recipientUserId: id,
        ...payload,
      }).catch((err) => console.error('[chat] push error:', err.message))
    )
  );
}

/**
 * Player: open / resume their single support thread (no assigned provider needed).
 * Provider: open thread with a specific user.
 */
router.post('/threads', requireAuth, rejectIfPlayerSupportOff, async (req, res, next) => {
  try {
    const body = z
      .object({
        userId: z.number().int().positive().optional(),
      })
      .parse(req.body || {});

    if (req.user.role === 'player') {
      const userId = req.user.id;
      const existing = await query(
        `SELECT id, provider_id AS providerId, claimed_provider_id AS claimedProviderId
         FROM chat_threads
         WHERE user_id = :userId
         ORDER BY updated_at DESC
         LIMIT 1`,
        { userId }
      );
      if (existing[0]) {
        return res.json({
          ok: true,
          threadId: existing[0].id,
          existing: true,
          providerId: existing[0].providerId,
          claimedProviderId: existing[0].claimedProviderId,
        });
      }
      const result = await query(
        `INSERT INTO chat_threads (user_id, provider_id, claimed_provider_id)
         VALUES (:userId, NULL, NULL)`,
        { userId }
      );
      return res.status(201).json({
        ok: true,
        threadId: result.insertId,
        existing: false,
        providerId: null,
        claimedProviderId: null,
      });
    }

    // Provider / admin creating thread with a user
    const providerId = req.user.id;
    const userId = body.userId;
    if (!userId) {
      return res.status(400).json({ ok: false, error: 'USER_REQUIRED' });
    }

    const existing = await query(
      `SELECT id FROM chat_threads WHERE user_id = :userId LIMIT 1`,
      { userId }
    );
    if (existing[0]) {
      return res.json({ ok: true, threadId: existing[0].id, existing: true });
    }
    const result = await query(
      `INSERT INTO chat_threads (user_id, provider_id, claimed_provider_id)
       VALUES (:userId, :providerId, :providerId)`,
      { userId, providerId }
    );
    res.status(201).json({ ok: true, threadId: result.insertId });
  } catch (err) {
    next(err);
  }
});

router.post('/threads/:threadId/read', requireAuth, rejectIfPlayerSupportOff, async (req, res, next) => {
  try {
    const threadId = Number(req.params.threadId);

    if (req.user.role === 'player') {
      await query(
        `UPDATE chat_threads SET unread_for_user = 0
         WHERE id = :threadId AND user_id = :userId`,
        { threadId, userId: req.user.id }
      );
      // Blue ticks: provider messages become read
      await query(
        `UPDATE chat_messages SET status = 'read'
         WHERE thread_id = :threadId
           AND sender_role = 'provider'
           AND status <> 'read'`,
        { threadId }
      );
    } else {
      await query(
        `UPDATE chat_threads SET unread_for_provider = 0
         WHERE id = :threadId`,
        { threadId }
      );
      // Blue ticks: player messages become read
      await query(
        `UPDATE chat_messages SET status = 'read'
         WHERE thread_id = :threadId
           AND sender_role = 'user'
           AND status <> 'read'`,
        { threadId }
      );
    }

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.get(
  '/threads',
  requireAuth,
  rejectIfPlayerSupportOff,
  requireRole('provider', 'admin', 'player'),
  async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 100);
      await ensureChatFeatureSchema();

      if (req.user.role === 'player') {
        const rows = await query(
          `SELECT t.id, t.user_id AS userId, t.provider_id AS providerId,
                  t.claimed_provider_id AS claimedProviderId,
                  t.unread_for_provider AS unreadForProvider,
                  t.unread_for_user AS unreadForUser,
                  t.last_message_preview AS lastMessagePreview,
                  t.last_message_at AS lastMessageAt,
                  t.updated_at AS updatedAt,
                  COALESCE(cp.name, p.name, 'Support') AS providerName,
                  (
                    SELECT m.sender_role FROM chat_messages m
                    WHERE m.thread_id = t.id
                    ORDER BY m.id DESC LIMIT 1
                  ) AS lastSenderRole,
                  (
                    SELECT m.id FROM chat_messages m
                    WHERE m.thread_id = t.id
                    ORDER BY m.id DESC LIMIT 1
                  ) AS lastMessageId
           FROM chat_threads t
           LEFT JOIN users p ON p.id = t.provider_id
           LEFT JOIN users cp ON cp.id = t.claimed_provider_id
           WHERE t.user_id = :userId
           ORDER BY t.updated_at DESC
           LIMIT ${limit}`,
          { userId: req.user.id }
        );
        await markIncomingDelivered(req.user);
        return res.json({ ok: true, items: rows });
      }

      // Shared inbox — all providers see every player support thread
      const rows = await query(
        `SELECT t.id, t.user_id AS userId, t.provider_id AS providerId,
                t.claimed_provider_id AS claimedProviderId,
                t.unread_for_provider AS unreadForProvider,
                t.unread_for_user AS unreadForUser,
                t.last_message_preview AS lastMessagePreview,
                t.last_message_at AS lastMessageAt,
                t.updated_at AS updatedAt,
                u.name AS userName,
                u.phone AS userPhone,
                cp.name AS claimedProviderName,
                CASE
                  WHEN t.claimed_provider_id IS NULL THEN 'open'
                  WHEN t.claimed_provider_id = :me THEN 'mine'
                  ELSE 'claimed'
                END AS claimStatus,
                (
                  SELECT m.sender_role FROM chat_messages m
                  WHERE m.thread_id = t.id
                  ORDER BY m.id DESC LIMIT 1
                ) AS lastSenderRole,
                (
                  SELECT m.id FROM chat_messages m
                  WHERE m.thread_id = t.id
                  ORDER BY m.id DESC LIMIT 1
                ) AS lastMessageId
         FROM chat_threads t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN users cp ON cp.id = t.claimed_provider_id
         LEFT JOIN chat_thread_clears clr
           ON clr.thread_id = t.id AND clr.user_id = :me
         WHERE clr.thread_id IS NULL
            OR COALESCE((
                 SELECT MAX(m.id) FROM chat_messages m WHERE m.thread_id = t.id
               ), 0) > clr.cleared_message_id
         ORDER BY
           CASE WHEN t.claimed_provider_id IS NULL THEN 0 ELSE 1 END,
           t.updated_at DESC
         LIMIT ${limit}`,
        { me: req.user.id }
      );
      await markIncomingDelivered(req.user);
      res.json({ ok: true, items: rows });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/threads/:threadId/messages', requireAuth, rejectIfPlayerSupportOff, async (req, res, next) => {
  try {
    const threadId = Number(req.params.threadId);
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const cursor = req.query.cursor ? Number(req.query.cursor) : null;

    const threads = await query(
      `SELECT t.id, t.user_id, t.provider_id, t.claimed_provider_id,
              cp.name AS claimedProviderName, u.name AS userName
       FROM chat_threads t
       LEFT JOIN users cp ON cp.id = t.claimed_provider_id
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.id = :id LIMIT 1`,
      { id: threadId }
    );
    const thread = threads[0];
    if (!thread) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }

    if (!canAccessThread(thread.user_id, req.user)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }

    await ensureChatFeatureSchema();

    // Double tick: mark other party's "sent" messages as delivered
    const otherRole =
      req.user.role === 'player' ? 'provider' : 'user';
    await query(
      `UPDATE chat_messages SET status = 'delivered'
       WHERE thread_id = :threadId
         AND sender_role = :otherRole
         AND status = 'sent'`,
      { threadId, otherRole }
    );

    const rows = await query(
      `SELECT m.id, m.sender_role AS sender, m.sender_id AS senderId, m.text,
              m.kind, m.call_id AS callId, m.call_outcome AS callOutcome,
              m.call_duration_sec AS callDurationSec,
              m.attachment_kind AS attachmentKind,
              m.attachment_name AS attachmentName,
              m.attachment_uri AS attachmentUri,
              m.attachment_duration_ms AS attachmentDurationMs,
              m.status, m.created_at AS createdAt, m.is_auto AS isAuto,
              m.deleted_at AS deletedAt,
              r.id AS replyId,
              r.deleted_at AS replyDeletedAt,
              r.sender_role AS replySender,
              LEFT(r.text, 300) AS replyText,
              r.attachment_kind AS replyAttachmentKind,
              r.attachment_name AS replyAttachmentName
       FROM chat_messages m
       LEFT JOIN chat_messages r ON r.id = m.reply_to_id
       WHERE m.thread_id = :threadId
         AND (:cursor IS NULL OR m.id < :cursor)
         AND NOT EXISTS (
           SELECT 1 FROM chat_message_hidden h
           WHERE h.user_id = :viewerId AND h.message_id = m.id
         )
         AND m.id > COALESCE((
           SELECT c.cleared_message_id FROM chat_thread_clears c
           WHERE c.user_id = :viewerId AND c.thread_id = :threadId
         ), 0)
       ORDER BY m.id DESC
       LIMIT ${limit}`,
      { threadId, cursor, viewerId: req.user.id }
    );

    const reactions = await reactionsByMessage(
      rows.map((r) => r.id),
      req.user.id
    );
    const items = rows
      .map((row) => shapeMessage(row, reactions.get(Number(row.id)), req.user.id))
      .reverse();

    res.json({
      ok: true,
      items,
      nextCursor: rows.length ? rows[0].id : null,
      thread: {
        id: thread.id,
        userId: thread.user_id,
        providerId: thread.provider_id,
        claimedProviderId: thread.claimed_provider_id,
        claimedProviderName: thread.claimedProviderName || null,
        userName: thread.userName || null,
        supportBlocked: await isUserSupportBlocked(thread.user_id),
        claimStatus:
          !thread.claimed_provider_id
            ? 'open'
            : thread.claimed_provider_id === req.user.id
              ? 'mine'
              : 'claimed',
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/threads/:threadId/messages', requireAuth, rejectIfPlayerSupportOff, async (req, res, next) => {
  try {
    const threadId = Number(req.params.threadId);
    const body = z
      .object({
        text: z.string().max(2000).optional(),
        attachment: z
          .object({
            kind: z.enum(['image', 'file', 'audio']),
            name: z.string().max(255),
            uri: z.string().min(1),
            durationMs: z.number().int().positive().optional(),
          })
          .optional(),
        replyToId: z.number().int().positive().optional(),
      })
      .parse(req.body);

    const threads = await query(
      `SELECT id, user_id, provider_id, claimed_provider_id,
              unread_for_provider, unread_for_user
       FROM chat_threads WHERE id = :id LIMIT 1`,
      { id: threadId }
    );
    const thread = threads[0];
    if (!thread) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }

    if (!canAccessThread(thread.user_id, req.user)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }

    if (req.user.role === 'player' && (await isUserSupportBlocked(req.user.id))) {
      return res.status(403).json({
        ok: false,
        error: 'SUPPORT_BLOCKED',
        message: 'Support has blocked you. You cannot call or send messages.',
      });
    }

    const senderRole = req.user.role === 'player' ? 'user' : 'provider';

    const text =
      (body.text || '').trim() ||
      (body.attachment
        ? body.attachment.kind === 'audio'
          ? 'Voice note'
          : body.attachment.name
        : '');
    if (!text && !body.attachment) {
      return res.status(400).json({ ok: false, error: 'EMPTY_MESSAGE' });
    }

    const preview = clipPreview(
      body.attachment?.kind === 'audio'
        ? '🎤 Voice note'
        : body.attachment
          ? `📎 ${body.attachment.name}`
          : text
    );

    await ensureChatFeatureSchema();
    const replyToId = await findReplyTarget(threadId, body.replyToId);
    if (body.replyToId && !replyToId) {
      return res.status(400).json({
        ok: false,
        error: 'INVALID_REPLY',
        message: 'The message you are replying to is no longer available.',
      });
    }

    // First provider reply claims the thread
    const shouldClaim =
      senderRole === 'provider' && !thread.claimed_provider_id;

    const msg = await withTransaction(async (conn) => {
      const [locked] = await conn.execute(
        `SELECT unread_for_provider, unread_for_user
         FROM chat_threads WHERE id = :threadId FOR UPDATE`,
        { threadId }
      );
      const counts = locked[0] || thread;

      const [ins] = await conn.execute(
        `INSERT INTO chat_messages
          (thread_id, sender_role, sender_id, reply_to_id, text,
           attachment_kind, attachment_name, attachment_uri, attachment_duration_ms, status)
         VALUES
          (:threadId, :senderRole, :senderId, :replyToId, :text,
           :kind, :name, :uri, :durationMs, 'sent')`,
        {
          threadId,
          senderRole,
          senderId: req.user.id,
          replyToId,
          text,
          kind: body.attachment?.kind || null,
          name: body.attachment?.name || null,
          uri: body.attachment?.uri || null,
          durationMs: body.attachment?.durationMs || null,
        }
      );

      const autoReply =
        senderRole === 'user'
          ? await insertWelcomeIfFirstMessage(conn, {
              threadId,
              firstMessageId: ins.insertId,
            })
          : null;
      const lastPreview = autoReply ? clipPreview(autoReply.text) : preview;

      const unreadProvider =
        senderRole === 'user' ? Number(counts.unread_for_provider || 0) + 1 : 0;
      const unreadUser =
        senderRole === 'provider' || autoReply
          ? Number(counts.unread_for_user || 0) + 1
          : Number(counts.unread_for_user || 0);

      if (shouldClaim) {
        await updateThreadAfterMessage(
          conn,
          `UPDATE chat_threads
           SET last_message_preview = :preview,
               last_message_at = NOW(),
               unread_for_provider = :unreadProvider,
               unread_for_user = :unreadUser,
               provider_id = :claimId,
               claimed_provider_id = :claimId,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = :threadId`,
          {
            preview: lastPreview,
            unreadProvider,
            unreadUser,
            claimId: req.user.id,
            threadId,
          }
        );
      } else {
        await updateThreadAfterMessage(
          conn,
          `UPDATE chat_threads
           SET last_message_preview = :preview,
               last_message_at = NOW(),
               unread_for_provider = :unreadProvider,
               unread_for_user = :unreadUser,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = :threadId`,
          { preview: lastPreview, unreadProvider, unreadUser, threadId }
        );
      }

      return { id: ins.insertId, autoReply };
    });

    // Push notifications
    (async () => {
      try {
        const [names, providerIds] = await Promise.all([
          query(`SELECT name FROM users WHERE id = :id LIMIT 1`, { id: req.user.id }),
          senderRole === 'user' ? getAllProviderIds() : [],
        ]);
        const pushTitle =
          names[0]?.name || (senderRole === 'user' ? 'Player' : 'Provider');

        const playerChatOff =
          senderRole === 'provider' &&
          !supportPublicConfig(await getAppSettings()).supportChat;

        publishChatMessage({
          silent: playerChatOff,
          threadId,
          // Fallback polling sees the auto reply's id for this same message.
          messageId: msg.autoReply?.id || msg.id,
          senderRole,
          senderId: req.user.id,
          playerId: thread.user_id,
          title: pushTitle,
          preview,
          userName: senderRole === 'user' ? pushTitle : '',
        });

        if (senderRole === 'user') {
          // Broadcast to ALL active providers
          await notifyProviders(providerIds, {
            title: pushTitle,
            body: preview,
            threadId,
            senderRole,
            userId: req.user.id,
            userName: pushTitle,
            messageId: msg.autoReply?.id || msg.id,
          });
        } else {
          await sendChatPush({
            recipientUserId: thread.user_id,
            title: pushTitle,
            body: preview,
            threadId,
            senderRole,
            userId: thread.user_id,
            userName: '',
            messageId: msg.id,
          });
        }
      } catch (err) {
        console.error('[chat] push error:', err.message);
      }
    })();

    res.status(201).json({
      ok: true,
      messageId: msg.id,
      preview,
      autoReply: msg.autoReply,
      claimed: shouldClaim,
      claimedProviderId: shouldClaim ? req.user.id : thread.claimed_provider_id,
    });
  } catch (err) {
    next(err);
  }
});

/** Shared greeting every provider sees and edits; one value for all players. */
router.get(
  '/welcome',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      res.json({ ok: true, welcome: await getSupportWelcome(), maxLength: WELCOME_MAX_LENGTH });
    } catch (err) {
      next(err);
    }
  }
);

router.put(
  '/welcome',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          enabled: z.boolean().optional(),
          message: z
            .string()
            .trim()
            .max(WELCOME_MAX_LENGTH, `Keep the message under ${WELCOME_MAX_LENGTH} characters`)
            .optional(),
        })
        .refine((v) => v.enabled !== undefined || v.message !== undefined, {
          message: 'Nothing to update',
        })
        .parse(req.body || {});
      const welcome = await updateSupportWelcome(body, req.user.id);
      res.json({ ok: true, welcome, maxLength: WELCOME_MAX_LENGTH });
    } catch (err) {
      if (err.code === 'WELCOME_MESSAGE_REQUIRED') {
        return res.status(400).json({ ok: false, error: err.code, message: err.message });
      }
      next(err);
    }
  }
);

router.post(
  '/messages/:messageId/reactions',
  requireAuth,
  rejectIfPlayerSupportOff,
  async (req, res, next) => {
    try {
      const messageId = Number(req.params.messageId);
      if (!Number.isInteger(messageId) || messageId <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_MESSAGE' });
      }
      const body = z
        .object({ emoji: z.string().max(32).nullable().optional() })
        .parse(req.body || {});
      const emoji = body.emoji ? body.emoji.trim() : null;
      if (emoji && !isValidReactionEmoji(emoji)) {
        return res.status(400).json({
          ok: false,
          error: 'INVALID_EMOJI',
          message: 'Please choose a valid emoji.',
        });
      }

      await ensureChatFeatureSchema();
      const message = await findMessageThread(messageId);
      if (!message) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      if (!canAccessThread(message.threadUserId, req.user)) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      if (message.deletedAt) {
        return res.status(409).json({
          ok: false,
          error: 'MESSAGE_DELETED',
          message: 'This message was deleted.',
        });
      }
      if (req.user.role === 'player' && (await isUserSupportBlocked(req.user.id))) {
        return res.status(403).json({
          ok: false,
          error: 'SUPPORT_BLOCKED',
          message: 'Support has blocked you. You cannot call or send messages.',
        });
      }

      const reactions = await setMessageReaction({
        messageId,
        userId: req.user.id,
        emoji,
      });
      res.json({ ok: true, messageId, reactions });
    } catch (err) {
      next(err);
    }
  }
);

/** Clear this thread for the signed-in provider only. The player keeps the chat. */
router.post(
  '/threads/:threadId/clear',
  requireAuth,
  requireRole('provider', 'admin'),
  async (req, res, next) => {
    try {
      const threadId = Number(req.params.threadId);
      if (!Number.isInteger(threadId) || threadId <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_THREAD' });
      }
      await ensureChatFeatureSchema();
      const threads = await query(
        `SELECT id, user_id FROM chat_threads WHERE id = :id LIMIT 1`,
        { id: threadId }
      );
      if (!threads[0]) {
        return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
      }
      const latest = await query(
        `SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE thread_id = :id`,
        { id: threadId }
      );
      await query(
        `INSERT INTO chat_thread_clears (user_id, thread_id, cleared_message_id, cleared_at)
         VALUES (:userId, :threadId, :clearedMessageId, NOW())
         ON DUPLICATE KEY UPDATE
           cleared_message_id = VALUES(cleared_message_id),
           cleared_at = NOW()`,
        {
          userId: req.user.id,
          threadId,
          clearedMessageId: Number(latest[0]?.id || 0),
        }
      );
      res.json({ ok: true, threadId });
    } catch (err) {
      next(err);
    }
  }
);

/** Delete for everyone (own messages only) or hide for the caller. */
router.post(
  '/messages/:messageId/delete',
  requireAuth,
  rejectIfPlayerSupportOff,
  async (req, res, next) => {
    try {
      const messageId = Number(req.params.messageId);
      if (!Number.isInteger(messageId) || messageId <= 0) {
        return res.status(400).json({ ok: false, error: 'INVALID_MESSAGE' });
      }
      const body = z
        .object({ scope: z.enum(['me', 'everyone']) })
        .parse(req.body || {});
      const result = await deleteChatMessage({
        messageId,
        scope: body.scope,
        user: req.user,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
