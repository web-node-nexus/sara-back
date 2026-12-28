/**
 * Support call log for staff: every voice call between players and support,
 * built from the call events written into chat threads.
 */
const { query } = require('../config/db');
const { ensureChatFeatureSchema } = require('./chatMessages');

const MISSED_OUTCOMES = ['missed', 'declined'];

function shapeCall(row) {
  const direction = row.callerRole === 'user' ? 'incoming' : 'outgoing';
  const outcome = row.outcome || 'completed';
  return {
    id: Number(row.id),
    callId: row.callId,
    threadId: Number(row.threadId),
    userId: Number(row.userId),
    userName: row.userName || 'Player',
    userPhone: row.userPhone || null,
    direction,
    outcome,
    missed: MISSED_OUTCOMES.includes(outcome),
    durationSec: row.durationSec == null ? null : Number(row.durationSec),
    staffName: row.staffName || null,
    createdAt: row.startedAt || row.createdAt,
  };
}

/**
 * @param {{ limit: number, cursor: number|null, filter: 'all'|'missed', search: string }} opts
 */
async function listCallHistory({ limit, cursor, filter, search }) {
  await ensureChatFeatureSchema();
  const where = [`m.kind = 'call'`, `(:cursor IS NULL OR m.id < :cursor)`];
  const params = { cursor };

  if (filter === 'missed') {
    where.push(`m.sender_role = 'user'`, `m.call_outcome IN ('missed', 'declined')`);
  }
  const q = String(search || '').trim();
  if (q) {
    where.push(`(u.name LIKE :q OR u.phone LIKE :q)`);
    params.q = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  }

  const rows = await query(
    `SELECT m.id, m.call_id AS callId, m.thread_id AS threadId,
            m.sender_role AS callerRole, m.call_outcome AS outcome,
            m.call_duration_sec AS durationSec, m.created_at AS createdAt,
            ci.created_at AS startedAt,
            t.user_id AS userId, u.name AS userName, u.phone AS userPhone,
            staff.name AS staffName
     FROM chat_messages m
     JOIN chat_threads t ON t.id = m.thread_id
     JOIN users u ON u.id = t.user_id
     LEFT JOIN call_invites ci ON ci.call_id = m.call_id COLLATE utf8mb4_unicode_ci
     LEFT JOIN users staff ON staff.id =
       CASE WHEN m.sender_role = 'provider' THEN m.sender_id ELSE ci.callee_id END
     WHERE ${where.join(' AND ')}
     ORDER BY m.id DESC
     LIMIT ${limit + 1}`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: page.map(shapeCall),
    nextCursor: hasMore ? Number(page[page.length - 1].id) : null,
  };
}

module.exports = { listCallHistory };
