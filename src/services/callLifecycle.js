/**
 * Call lifecycle: ring timeout, terminal states, and the call events that are
 * written into the chat thread (missed / declined / completed).
 */
const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const { config } = require('../config/env');
const { ensureCallSchema } = require('./callSchema');
const { getFirebaseAdmin, sendCallEndedPush } = require('./pushNotifications');
const { publishToUsers } = require('./liveEvents');

const RING_TIMEOUT_SEC = 45;
const RING_TIMEOUT_MS = RING_TIMEOUT_SEC * 1000;
/** Ringing rows older than this predate the lifecycle job; close them silently. */
const STALE_RING_SEC = 10 * 60;
/** Silence allowed while an answered call is still connecting. */
const PARTICIPANT_GONE_SEC = 60;
/**
 * Connected calls: Android pauses JS timers when the screen is off, and older
 * builds have no native heartbeat. Agora drops a dead peer within ~20 s and
 * the surviving side hangs up, so this is only a backstop.
 */
const CONNECTED_GONE_SEC = 10 * 60;
/** Upper bound on how long an API response waits for Firebase. */
const SIDE_EFFECT_WAIT_MS = 800;
const EXPIRY_INTERVAL_MS = 5 * 1000;
const FINISH_ATTEMPTS = 3;

const OUTCOME_TEXT = {
  missed: 'Missed voice call',
  declined: 'Declined voice call',
};

function formatDuration(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function callEventText(outcome, durationSec) {
  if (OUTCOME_TEXT[outcome]) return OUTCOME_TEXT[outcome];
  return durationSec ? `Voice call · ${formatDuration(durationSec)}` : 'Voice call';
}

function declineSignature(callId, calleeId) {
  return crypto
    .createHmac('sha256', config.jwt.accessSecret)
    .update(`call-decline:${callId}:${calleeId}`)
    .digest('base64url');
}

/** Lets the callee's notification "Decline" button work without a session. */
function signDeclineToken(callId, calleeId) {
  return declineSignature(String(callId), Number(calleeId));
}

function verifyDeclineToken(callId, calleeId, token) {
  const expected = Buffer.from(declineSignature(String(callId), Number(calleeId)));
  const given = Buffer.from(String(token || ''));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Per-participant token for the native heartbeat service. */
function heartbeatSignature(callId, userId) {
  return crypto
    .createHmac('sha256', config.jwt.accessSecret)
    .update(`call-heartbeat:${callId}:${userId}`)
    .digest('base64url');
}

function signHeartbeatToken(callId, userId) {
  return heartbeatSignature(String(callId), Number(userId));
}

function verifyHeartbeatToken(callId, userId, token) {
  const expected = Buffer.from(signHeartbeatToken(callId, userId));
  const given = Buffer.from(String(token || ''));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Firebase writes can hang while offline; never hold a call request on them. */
function settleWithin(promise, ms = SIDE_EFFECT_WAIT_MS) {
  let timer;
  const safe = Promise.resolve(promise).catch((err) =>
    console.error('[call] side effect:', err?.message)
  );
  return Promise.race([
    safe,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function announce(call, status, endReason = null) {
  publishToUsers([call.callerId, call.calleeId], {
    type: 'call_status',
    callId: call.callId,
    threadId: Number(call.threadId),
    status,
    endReason,
  });
}

async function loadCall(callId) {
  await ensureCallSchema();
  const rows = await query(
    `SELECT call_id AS callId, thread_id AS threadId, status,
            caller_id AS callerId, callee_id AS calleeId,
            caller_name AS callerName, end_reason AS endReason, media,
            connected_at AS connectedAt, logged_at AS loggedAt,
            created_at AS createdAt,
            TIMESTAMPDIFF(SECOND, created_at, NOW()) AS ageSec,
            TIMESTAMPDIFF(SECOND, connected_at, NOW()) AS talkSec
     FROM call_invites WHERE call_id = :callId LIMIT 1`,
    { callId }
  );
  return rows[0] || null;
}

function ringRemainingMs(call) {
  if (!call || call.status !== 'ringing') return 0;
  return Math.max(0, RING_TIMEOUT_MS - Number(call.ageSec || 0) * 1000);
}

/**
 * Decide the terminal state for a call. Returns null when the call should be
 * left alone (e.g. a ring timeout racing an answer).
 */
function resolveTermination(call, { reason, byUserId }) {
  const isCallee = Number(byUserId) === Number(call.calleeId);

  if (reason === 'timeout') {
    if (call.status !== 'ringing') return null;
    return { status: 'ended', outcome: 'missed', endReason: 'no_answer' };
  }
  // A late "Decline" must not cut a call that was already answered.
  if (reason === 'rejected' && (call.status === 'accepted' || call.status === 'connected')) {
    return null;
  }
  if (reason === 'update_required') {
    return { status: 'ended', outcome: 'missed', endReason: 'update_required' };
  }
  if (call.status === 'ringing' && (reason === 'rejected' || isCallee)) {
    return { status: 'rejected', outcome: 'declined', endReason: 'declined' };
  }
  if (call.connectedAt) {
    return {
      status: 'ended',
      outcome: 'completed',
      endReason: 'completed',
      durationSec: Math.max(0, Number(call.talkSec || 0)),
    };
  }
  if (call.status === 'ringing') {
    return { status: 'ended', outcome: 'missed', endReason: 'cancelled' };
  }
  if (call.status === 'accepted' || call.status === 'connected') {
    return { status: 'ended', outcome: 'completed', endReason: 'failed', durationSec: 0 };
  }
  // Already terminal before this service existed: close without a chat event.
  return { status: call.status, outcome: null, endReason: call.status };
}

async function callerSenderRole(callerId) {
  const rows = await query(`SELECT role FROM users WHERE id = :id LIMIT 1`, {
    id: callerId,
  });
  return rows[0]?.role === 'player' ? 'user' : 'provider';
}

async function insertCallEvent(call, { outcome, durationSec }) {
  const senderRole = await callerSenderRole(call.callerId);
  const text = callEventText(outcome, durationSec);
  const missed = outcome === 'missed';

  await withTransaction(async (conn) => {
    const [ins] = await conn.execute(
      `INSERT IGNORE INTO chat_messages
         (thread_id, sender_role, sender_id, kind, text,
          call_id, call_outcome, call_duration_sec, status)
       VALUES
         (:threadId, :senderRole, :senderId, 'call', :text,
          :callId, :outcome, :durationSec, 'sent')`,
      {
        threadId: call.threadId,
        senderRole,
        senderId: call.callerId,
        text,
        callId: call.callId,
        outcome,
        durationSec: durationSec == null ? null : Math.round(durationSec),
      }
    );
    if (!ins.affectedRows) return;
    await conn.execute(
      `UPDATE chat_threads
       SET last_message_preview = :preview,
           last_message_at = NOW(),
           unread_for_provider = unread_for_provider + :bumpProvider,
           unread_for_user = unread_for_user + :bumpUser,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = :threadId`,
      {
        preview: `📞 ${text}`,
        bumpProvider: missed && senderRole === 'user' ? 1 : 0,
        bumpUser: missed && senderRole === 'provider' ? 1 : 0,
        threadId: call.threadId,
      }
    );
  });
}

async function syncRealtime(call, status, endReason) {
  const admin = getFirebaseAdmin();
  if (!admin) return;
  const db = admin.database();
  await db
    .ref(`calls/${call.callId}/meta`)
    .update({ status, endReason, endedAt: Date.now() })
    .catch(() => null);
  await db.ref(`incoming/${call.calleeId}/${call.callId}`).remove().catch(() => null);
}

async function runSideEffects(call, decision) {
  const tasks = [syncRealtime(call, decision.status, decision.endReason)];
  if (decision.outcome) {
    tasks.push(insertCallEvent(call, decision));
  }
  if (call.status === 'ringing') {
    tasks.push(
      sendCallEndedPush({
        recipientUserId: call.calleeId,
        callId: call.callId,
        threadId: call.threadId,
        callerName: call.callerName,
        missed: decision.outcome === 'missed',
      })
    );
  }
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error(`[call] finish side effect (${call.callId}):`, r.reason?.message);
    }
  }
}

/**
 * Move a call into its terminal state exactly once, then log it to chat and
 * stop the callee's ringing UI.
 *
 * reason: 'timeout' | 'hangup' | 'rejected' | 'update_required'
 */
async function finishCall(callId, { reason, byUserId = null }) {
  for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt += 1) {
    const call = await loadCall(callId);
    if (!call) return null;
    if (call.loggedAt) {
      return { status: call.status, endReason: call.endReason, outcome: null };
    }
    const decision = resolveTermination(call, { reason, byUserId });
    if (!decision) return null;

    const res = await query(
      `UPDATE call_invites
       SET status = :status, end_reason = :endReason,
           ended_at = NOW(), logged_at = NOW()
       WHERE call_id = :callId AND status = :prevStatus AND logged_at IS NULL`,
      {
        status: decision.status,
        endReason: decision.endReason,
        callId,
        prevStatus: call.status,
      }
    );
    if (res.affectedRows === 1) {
      announce(call, decision.status, decision.endReason);
      // Repeat once the chat entry exists so open chats pick it up.
      const sideEffects = runSideEffects(call, decision).then(() =>
        announce(call, decision.status, decision.endReason)
      );
      await settleWithin(sideEffects);
      return decision;
    }
  }
  return null;
}

/** Callee picked up: only a still-ringing call can be answered. */
async function markAccepted(callId, calleeId) {
  await ensureCallSchema();
  const res = await query(
    `UPDATE call_invites SET status = 'accepted', callee_seen_at = NOW(),
            caller_seen_at = NOW()
     WHERE call_id = :callId AND callee_id = :calleeId
       AND status = 'ringing' AND logged_at IS NULL
       AND created_at > NOW() - INTERVAL ${RING_TIMEOUT_SEC} SECOND`,
    { callId, calleeId }
  );
  const call = await loadCall(callId);
  if (call && res.affectedRows === 1) announce(call, 'accepted');
  return call;
}

async function markConnected(callId) {
  await ensureCallSchema();
  await query(
    `UPDATE call_invites
     SET status = 'connected', connected_at = COALESCE(connected_at, NOW()),
         caller_seen_at = NOW(), callee_seen_at = NOW()
     WHERE call_id = :callId AND logged_at IS NULL
       AND status IN ('accepted', 'connected')`,
    { callId }
  );
  return loadCall(callId);
}

/** A participant's app checked in; throttled so polling doesn't write every second. */
async function touchParticipant(call, userId) {
  if (!call || call.loggedAt) return;
  const column =
    Number(userId) === Number(call.callerId)
      ? 'caller_seen_at'
      : Number(userId) === Number(call.calleeId)
        ? 'callee_seen_at'
        : null;
  if (!column) return;
  await query(
    `UPDATE call_invites SET ${column} = NOW()
     WHERE call_id = :callId AND logged_at IS NULL
       AND (${column} IS NULL OR ${column} < NOW() - INTERVAL 3 SECOND)`,
    { callId: call.callId }
  );
}

/** Lazily expire a single call when a client polls it. */
async function refreshCall(callId) {
  const call = await loadCall(callId);
  if (call && call.status === 'ringing' && !call.loggedAt && ringRemainingMs(call) === 0) {
    await finishCall(callId, { reason: 'timeout' });
    return loadCall(callId);
  }
  return call;
}

async function expireRingingCalls() {
  await ensureCallSchema();
  await query(
    `UPDATE call_invites
     SET status = 'ended', end_reason = 'expired', ended_at = NOW(), logged_at = NOW()
     WHERE status = 'ringing' AND logged_at IS NULL
       AND created_at < NOW() - INTERVAL ${STALE_RING_SEC} SECOND`
  );
  const rows = await query(
    `SELECT call_id AS callId FROM call_invites
     WHERE status = 'ringing' AND logged_at IS NULL
       AND created_at <= NOW() - INTERVAL ${RING_TIMEOUT_SEC} SECOND
     ORDER BY created_at ASC
     LIMIT 50`
  );
  for (const row of rows) {
    await finishCall(row.callId, { reason: 'timeout' }).catch((err) =>
      console.error(`[call] expire ${row.callId}:`, err.message)
    );
  }
  return rows.length + (await endAbandonedCalls());
}

/**
 * One side hung up without reaching the server (app killed, network lost):
 * end the call so the other side's screen closes too.
 */
async function endAbandonedCalls() {
  const limit = `NOW() - INTERVAL (CASE WHEN status = 'connected'
    THEN ${CONNECTED_GONE_SEC} ELSE ${PARTICIPANT_GONE_SEC} END) SECOND`;
  const callerGone = `COALESCE(caller_seen_at, created_at) < ${limit}`;
  const calleeGone = `COALESCE(callee_seen_at, created_at) < ${limit}`;
  const rows = await query(
    `SELECT call_id AS callId, caller_id AS callerId, callee_id AS calleeId,
            ${callerGone} AS callerGone
     FROM call_invites
     WHERE status IN ('accepted', 'connected') AND logged_at IS NULL
       AND (${callerGone} OR ${calleeGone})
     ORDER BY created_at ASC
     LIMIT 50`
  );
  for (const row of rows) {
    await finishCall(row.callId, {
      reason: 'hangup',
      byUserId: Number(row.callerGone) ? row.callerId : row.calleeId,
    }).catch((err) => console.error(`[call] abandon ${row.callId}:`, err.message));
  }
  return rows.length;
}

/** A caller can only be in one call; close leftovers from a lost response. */
async function endPreviousCallsBy(callerId) {
  await ensureCallSchema();
  const rows = await query(
    `SELECT call_id AS callId FROM call_invites
     WHERE caller_id = :callerId AND logged_at IS NULL
       AND status IN ('ringing', 'accepted', 'connected')`,
    { callerId }
  );
  for (const row of rows) {
    await finishCall(row.callId, { reason: 'hangup', byUserId: callerId }).catch((err) =>
      console.error(`[call] close previous ${row.callId}:`, err.message)
    );
  }
}

/** Staff who are already on, or being rung for, another call. */
async function busyUserIds() {
  await ensureCallSchema();
  const rows = await query(
    `SELECT caller_id AS callerId, callee_id AS calleeId FROM call_invites
     WHERE logged_at IS NULL AND status IN ('ringing', 'accepted', 'connected')`
  );
  return new Set(rows.flatMap((r) => [Number(r.callerId), Number(r.calleeId)]));
}

let expiryTimer = null;

function startCallExpiryJob() {
  if (expiryTimer) return;
  let running = false;
  expiryTimer = setInterval(() => {
    if (running) return;
    running = true;
    expireRingingCalls()
      .catch((err) => console.error('[call] expiry job:', err.message))
      .finally(() => {
        running = false;
      });
  }, EXPIRY_INTERVAL_MS);
  expiryTimer.unref?.();
}

module.exports = {
  RING_TIMEOUT_MS,
  RING_TIMEOUT_SEC,
  callEventText,
  signDeclineToken,
  verifyDeclineToken,
  signHeartbeatToken,
  verifyHeartbeatToken,
  settleWithin,
  endPreviousCallsBy,
  busyUserIds,
  loadCall,
  ringRemainingMs,
  resolveTermination,
  finishCall,
  markAccepted,
  markConnected,
  refreshCall,
  touchParticipant,
  expireRingingCalls,
  endAbandonedCalls,
  startCallExpiryJob,
};
