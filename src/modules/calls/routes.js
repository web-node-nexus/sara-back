const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const { query } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { listCallHistory } = require('../../services/callHistory');
const {
  getFirebaseAdmin,
  sendCallPush,
} = require('../../services/pushNotifications');
const { getAppSettings, supportPublicConfig } = require('../../services/appSettings');
const { getIceServers } = require('../../services/iceServers');
const { agoraCredentials, isAgoraConfigured } = require('../../services/agoraToken');
const {
  isUserSupportBlocked,
  ensureSupportBlocksTable,
} = require('../../services/supportBlocks');
const { ensureCallSchema } = require('../../services/callSchema');
const {
  canRing,
  loadRecipient,
  recipientAllows,
  isPrimaryDevice,
} = require('../../services/notificationAccess');
const { ensureNotificationsEnabledColumn } = require('../../services/userNotificationPrefs');
const {
  RING_TIMEOUT_MS,
  RING_TIMEOUT_SEC,
  signDeclineToken,
  verifyDeclineToken,
  loadCall,
  ringRemainingMs,
  finishCall,
  markAccepted,
  markConnected,
  refreshCall,
  touchParticipant,
  signHeartbeatToken,
  verifyHeartbeatToken,
  settleWithin,
  endPreviousCallsBy,
  busyUserIds,
} = require('../../services/callLifecycle');
const { publishToUsers } = require('../../services/liveEvents');

const router = express.Router();

function isParticipant(call, userId) {
  return (
    Number(call.callerId) === Number(userId) ||
    Number(call.calleeId) === Number(userId)
  );
}

function callStatusPayload(call) {
  return {
    callId: call.callId,
    status: call.status,
    endReason: call.endReason || null,
    callerId: call.callerId,
    calleeId: call.calleeId,
    callerName: call.callerName,
    threadId: call.threadId,
    media: call.media || 'webrtc',
    createdAt: call.createdAt,
    ringTimeoutMs: RING_TIMEOUT_MS,
    ringRemainingMs: ringRemainingMs(call),
  };
}

/** Loads the call and rejects non-participants; returns null after responding. */
async function participantCall(req, res) {
  const callId = String(req.params.callId || '');
  const call = callId ? await loadCall(callId) : null;
  if (!call) {
    res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    return null;
  }
  if (!isParticipant(call, req.user.id)) {
    res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    return null;
  }
  return call;
}

const PRUNE_EVERY_MS = 60 * 1000;
const lastPrune = new Map();

async function pruneStaleIncoming(userId) {
  const admin = getFirebaseAdmin();
  if (!admin || !userId) return;
  const now = Date.now();
  if (now - (lastPrune.get(userId) || 0) < PRUNE_EVERY_MS) return;
  if (lastPrune.size > 5000) lastPrune.clear();
  lastPrune.set(userId, now);
  try {
    const snap = await admin.database().ref(`incoming/${userId}`).get();
    const val = snap.val() || {};
    const cutoff = Date.now() - RING_TIMEOUT_MS;
    const updates = {};
    for (const [callId, invite] of Object.entries(val)) {
      const created = Number(invite?.createdAt || 0);
      if (!created || created < cutoff) updates[callId] = null;
    }
    if (Object.keys(updates).length) {
      await admin.database().ref(`incoming/${userId}`).update(updates);
    }
  } catch (err) {
    console.error('[call] prune incoming:', err.message);
  }
}

let signalingReady = false;

async function ensureCallSignalingSchema() {
  if (signalingReady) return;
  try {
    await query(`SELECT offer_sdp, answer_sdp FROM call_invites LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    try {
      await query(`ALTER TABLE call_invites ADD COLUMN offer_sdp MEDIUMTEXT NULL`);
    } catch (alterErr) {
      if (alterErr.code !== 'ER_DUP_FIELDNAME') throw alterErr;
    }
    try {
      await query(`ALTER TABLE call_invites ADD COLUMN answer_sdp MEDIUMTEXT NULL`);
    } catch (alterErr) {
      if (alterErr.code !== 'ER_DUP_FIELDNAME') throw alterErr;
    }
  }
  try {
    await query(
      `ALTER TABLE call_invites
         MODIFY COLUMN status ENUM('ringing','accepted','connected','rejected','ended')
         NOT NULL DEFAULT 'ringing'`
    );
  } catch (err) {
    console.error('[call] status enum:', err.message);
  }
  await query(
    `CREATE TABLE IF NOT EXISTS call_ice_candidates (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       call_id VARCHAR(32) NOT NULL,
       uid VARCHAR(32) NOT NULL,
       candidate TEXT NOT NULL,
       sdp_mid VARCHAR(64) NULL,
       sdp_mline_index INT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       KEY idx_call_ice_call_id (call_id, id      )
     )`
  );
  await ensureCallSchema();
  signalingReady = true;
}

async function loadCallForUser(callId, userId) {
  await ensureCallSignalingSchema();
  const rows = await query(
    `SELECT call_id AS callId, status, caller_id AS callerId,
            callee_id AS calleeId, caller_name AS callerName,
            thread_id AS threadId, offer_sdp AS offerSdp, answer_sdp AS answerSdp,
            end_reason AS endReason, media
     FROM call_invites WHERE call_id = :callId LIMIT 1`,
    { callId }
  );
  const row = rows[0];
  if (!row) return { error: 404 };
  if (
    Number(row.callerId) !== Number(userId) &&
    Number(row.calleeId) !== Number(userId)
  ) {
    return { error: 403 };
  }
  return { row };
}

/** Short-lived Firebase Auth custom token for RTDB signaling */
router.post('/firebase-token', requireAuth, async (req, res, next) => {
  try {
    const admin = getFirebaseAdmin();
    if (!admin) {
      return res.status(503).json({
        ok: false,
        error: 'FIREBASE_UNAVAILABLE',
        message: 'Firebase not configured on server',
      });
    }
    const uid = String(req.user.id);
    const token = await admin.auth().createCustomToken(uid, {
      role: req.user.role,
      loginId: req.user.loginId || '',
    });
    res.json({
      ok: true,
      token,
      uid,
      databaseURL:
        process.env.FIREBASE_DATABASE_URL ||
        `https://${process.env.FIREBASE_PROJECT_ID}-default-rtdb.firebaseio.com`,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Poll pending ringing invites for the logged-in user.
 * Works even when Firebase client Auth / RTDB listen fails (Expo Go, Auth not enabled).
 * MUST be registered before /:callId routes.
 */
router.get('/pending', requireAuth, async (req, res, next) => {
  try {
    await ensureSupportBlocksTable();
    await ensureCallSignalingSchema();
    void pruneStaleIncoming(req.user.id);
    const me = await loadRecipient(req.user.id);
    const primaryDevice = isPrimaryDevice(me, req.get('x-device-id'));
    const ringEnabled = await recipientAllows(me, 'call');
    if (!primaryDevice || !ringEnabled) {
      return res.json({
        ok: true,
        items: [],
        ringTimeoutMs: RING_TIMEOUT_MS,
        primaryDevice,
        ringEnabled,
      });
    }
    const rows = await query(
      `SELECT call_id AS callId, thread_id AS threadId,
              caller_id AS callerId, callee_id AS calleeId,
              caller_name AS callerName, status, created_at AS createdAt,
              TIMESTAMPDIFF(SECOND, created_at, NOW()) AS ageSec
       FROM call_invites
       WHERE callee_id = :me AND status = 'ringing' AND logged_at IS NULL
         AND created_at > (NOW() - INTERVAL ${RING_TIMEOUT_SEC} SECOND)
         AND caller_id NOT IN (SELECT user_id FROM support_user_blocks)
       ORDER BY created_at DESC
       LIMIT 5`,
      { me: req.user.id }
    );
    const items = rows.map(({ ageSec, ...row }) => ({
      ...row,
      ringRemainingMs: ringRemainingMs({ status: row.status, ageSec }),
    }));
    res.json({
      ok: true,
      items,
      ringTimeoutMs: RING_TIMEOUT_MS,
      primaryDevice,
      ringEnabled,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Start a 1:1 call on a chat thread.
 * Player → claimed/assigned provider (or any active provider).
 * Provider → thread's player.
 */
/** Support call log (staff only), newest first. */
router.get('/history', requireAuth, requireRole('provider', 'admin'), async (req, res, next) => {
  try {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(40),
        cursor: z.coerce.number().int().positive().optional(),
        filter: z.enum(['all', 'missed']).default('all'),
        search: z.string().trim().max(60).optional(),
      })
      .parse(req.query || {});
    const page = await listCallHistory({
      limit: q.limit,
      cursor: q.cursor ?? null,
      filter: q.filter,
      search: q.search || '',
    });
    res.json({ ok: true, ...page });
  } catch (err) {
    next(err);
  }
});

/**
 * Staff member to ring for a player's call. Providers who switched
 * notifications off never ring. The thread's own provider wins unless they
 * are busy and someone else is free.
 */
async function pickProvider(preferred) {
  await ensureNotificationsEnabledColumn();
  const [providers, busy] = await Promise.all([
    query(
      `SELECT id FROM users
       WHERE role = 'provider' AND status = 'active'
         AND COALESCE(notifications_enabled, 1) = 1
       ORDER BY id ASC`
    ),
    busyUserIds(),
  ]);
  let first = null;
  if (preferred && (await canRing(preferred))) {
    const rows = await query(
      `SELECT id FROM users WHERE id = :id AND status = 'active'
         AND role IN ('provider', 'admin') LIMIT 1`,
      { id: preferred }
    );
    first = rows[0]?.id || null;
  }
  const candidates = [first, ...providers.map((p) => p.id)].filter(Boolean);
  return candidates.find((id) => !busy.has(Number(id))) || candidates[0] || null;
}

router.post('/', requireAuth, async (req, res, next) => {
  try {
    await ensureCallSignalingSchema();
    const body = z
      .object({
        threadId: z.number().int().positive(),
        media: z.enum(['agora', 'webrtc']).optional(),
      })
      .parse(req.body);
    const media = body.media === 'agora' ? 'agora' : null;
    if (media === 'agora' && !isAgoraConfigured()) {
      return res.status(503).json({
        ok: false,
        error: 'CALLS_UNAVAILABLE',
        message: 'Voice calling is not set up on the server yet.',
      });
    }

    const threads = await query(
      `SELECT id, user_id, provider_id, claimed_provider_id
       FROM chat_threads WHERE id = :id LIMIT 1`,
      { id: body.threadId }
    );
    const thread = threads[0];
    if (!thread) {
      return res.status(404).json({ ok: false, error: 'THREAD_NOT_FOUND' });
    }

    const isPlayer = req.user.role === 'player';
    const isProvider =
      req.user.role === 'provider' || req.user.role === 'admin';

    let callerId = req.user.id;
    let calleeId = null;

    if (isPlayer) {
      const settings = await getAppSettings();
      if (!supportPublicConfig(settings).supportChat) {
        return res.status(403).json({
          ok: false,
          error: 'SUPPORT_CHAT_OFF',
          message: 'Support chat is currently unavailable',
        });
      }
      if (await isUserSupportBlocked(req.user.id)) {
        return res.status(403).json({
          ok: false,
          error: 'SUPPORT_BLOCKED',
          message: 'Support has blocked you. Calls cannot be placed.',
        });
      }
      if (thread.user_id !== req.user.id) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      await endPreviousCallsBy(callerId);
      calleeId = await pickProvider(thread.claimed_provider_id || thread.provider_id || null);
      if (!calleeId) {
        return res.status(400).json({
          ok: false,
          error: 'NO_PROVIDER',
          message: 'Support is not available for calls right now. Please send a message.',
        });
      }
    } else if (isProvider) {
      calleeId = thread.user_id;
      await endPreviousCallsBy(callerId);
      if (!(await canRing(calleeId))) {
        return res.status(409).json({
          ok: false,
          error: 'CALLS_OFF',
          message: 'Calls to users are turned off by admin.',
        });
      }
    } else {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }

    if (calleeId === callerId) {
      return res.status(400).json({ ok: false, error: 'INVALID_CALLEE' });
    }

    const calleeRows = await query(
      `SELECT id, name, role FROM users WHERE id = :id LIMIT 1`,
      { id: calleeId }
    );
    const callee = calleeRows[0];
    if (!callee) {
      return res.status(404).json({ ok: false, error: 'CALLEE_NOT_FOUND' });
    }

    const callerRows = await query(
      `SELECT id, name, role FROM users WHERE id = :id LIMIT 1`,
      { id: callerId }
    );
    const caller = callerRows[0];

    const callId = uuidv4().replace(/-/g, '').slice(0, 20);
    const invite = {
      callId,
      threadId: thread.id,
      callerId,
      callerName: caller?.name || 'Caller',
      calleeId,
      createdAt: Date.now(),
    };

    // Durable invite for API polling (primary ring path)
    await query(
      `INSERT INTO call_invites
         (call_id, thread_id, caller_id, callee_id, caller_name, status, media)
       VALUES
         (:callId, :threadId, :callerId, :calleeId, :callerName, 'ringing', :media)`,
      {
        callId,
        threadId: thread.id,
        callerId,
        calleeId,
        callerName: invite.callerName,
        media,
      }
    );

    publishToUsers([calleeId], { type: 'incoming_call', ...invite });

    // RTDB invite + call room (best-effort — used for WebRTC signaling)
    const admin = getFirebaseAdmin();
    const writeRealtime = async () => {
      if (!admin) return;
      try {
        await admin.database().ref(`calls/${callId}`).set({
          meta: {
            callId,
            threadId: thread.id,
            callerId,
            calleeId,
            status: 'ringing',
            createdAt: Date.now(),
          },
          offer: null,
          answer: null,
          candidates: {},
        });
        await admin
          .database()
          .ref(`incoming/${calleeId}/${callId}`)
          .set(invite);
      } catch (err) {
        console.error('[call] rtdb invite:', err.message);
      }
    };

    const push = sendCallPush({
      recipientUserId: calleeId,
      title: 'Incoming call',
      body: `${caller?.name || 'Someone'} calling…`,
      callId,
      threadId: thread.id,
      callerId,
      callerName: caller?.name || 'Caller',
      ringTimeoutMs: RING_TIMEOUT_MS,
      declineToken: signDeclineToken(callId, calleeId),
    }).catch((err) => console.error('[call] push:', err.message));
    // The caller's screen must not wait on Firebase.
    await settleWithin(Promise.all([writeRealtime(), push]));

    res.status(201).json({
      ok: true,
      callId,
      threadId: thread.id,
      callerId,
      calleeId,
      peerName: callee.name,
      peerRole: callee.role,
      ringTimeoutMs: RING_TIMEOUT_MS,
      media: media || 'webrtc',
      agora: media === 'agora' ? agoraCredentials({ callId, uid: callerId }) : undefined,
      heartbeatToken: signHeartbeatToken(callId, callerId),
      iceServers: media === 'agora' ? [] : await getIceServers(),
      databaseURL:
        process.env.FIREBASE_DATABASE_URL ||
        `https://${process.env.FIREBASE_PROJECT_ID}-default-rtdb.firebaseio.com`,
    });
  } catch (err) {
    next(err);
  }
});

function syncAnswered(call) {
  return settleWithin(writeAnswered(call));
}

async function writeAnswered(call) {
  const admin = getFirebaseAdmin();
  if (!admin) return;
  const latest = await loadCall(call.callId);
  if (!latest || latest.loggedAt) return;
  await admin
    .database()
    .ref(`calls/${call.callId}/meta`)
    .update({ status: latest.status, updatedAt: Date.now() })
    .catch(() => null);
  await admin
    .database()
    .ref(`incoming/${call.calleeId}/${call.callId}`)
    .remove()
    .catch(() => null);
}

/** Callee answered: clear the ringing invite. */
router.post('/:callId/clear-invite', requireAuth, async (req, res, next) => {
  try {
    const call = await participantCall(req, res);
    if (!call) return;
    if (Number(call.calleeId) !== Number(req.user.id)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    const current = await markAccepted(call.callId, req.user.id);
    if (current && current.status === 'accepted') await syncAnswered(current);
    res.json({ ok: true, ...callStatusPayload(current || call) });
  } catch (err) {
    next(err);
  }
});

/** Callee declined. */
router.post('/:callId/reject', requireAuth, async (req, res, next) => {
  try {
    const call = await participantCall(req, res);
    if (!call) return;
    if (Number(call.calleeId) !== Number(req.user.id)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await finishCall(call.callId, { reason: 'rejected', byUserId: req.user.id });
    const current = await loadCall(call.callId);
    res.json({ ok: true, ...callStatusPayload(current || call) });
  } catch (err) {
    next(err);
  }
});

/**
 * "Decline" pressed on the native ringing notification. The app may not be
 * running, so the push carries a per-call HMAC instead of a session token.
 */
router.post('/:callId/push-decline', async (req, res, next) => {
  try {
    const body = z
      .object({ token: z.string().min(16).max(128) })
      .parse(req.body || {});
    const call = await loadCall(String(req.params.callId || ''));
    if (!call || !verifyDeclineToken(call.callId, call.calleeId, body.token)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await finishCall(call.callId, {
      reason: 'rejected',
      byUserId: call.calleeId,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * Heartbeat from the native call service. It keeps running while JS timers
 * are paused (screen off, app in background).
 */
router.post('/:callId/heartbeat', async (req, res, next) => {
  try {
    const body = z
      .object({
        userId: z.coerce.number().int().positive(),
        token: z.string().min(16).max(128),
      })
      .parse(req.body || {});
    const callId = String(req.params.callId || '');
    if (!verifyHeartbeatToken(callId, body.userId, body.token)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    const call = await loadCall(callId);
    if (!call || !isParticipant(call, body.userId)) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    await touchParticipant(call, body.userId);
    const current = (await refreshCall(callId)) || call;
    res.json({ ok: true, status: current.status, endReason: current.endReason || null });
  } catch (err) {
    next(err);
  }
});

/** Hang up (caller cancel while ringing becomes a missed call). */
router.post('/:callId/end', requireAuth, async (req, res, next) => {
  try {
    const call = await participantCall(req, res);
    if (!call) return;
    await finishCall(call.callId, { reason: 'hangup', byUserId: req.user.id });
    const current = await loadCall(call.callId);
    res.json({ ok: true, ...callStatusPayload(current || call) });
  } catch (err) {
    next(err);
  }
});

/** Get call status (API poll fallback) */
router.get('/:callId/status', requireAuth, async (req, res, next) => {
  try {
    const call = await participantCall(req, res);
    if (!call) return;
    await touchParticipant(call, req.user.id).catch(() => null);
    const current = await refreshCall(call.callId);
    res.json({ ok: true, ...callStatusPayload(current || call) });
  } catch (err) {
    next(err);
  }
});

/** Update call status without Firebase */
router.post('/:callId/status', requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        status: z.enum(['accepted', 'connected', 'rejected', 'ended']),
      })
      .parse(req.body);
    const call = await participantCall(req, res);
    if (!call) return;
    await touchParticipant(call, req.user.id).catch(() => null);
    const isCallee = Number(call.calleeId) === Number(req.user.id);

    let current = call;
    if (body.status === 'accepted') {
      if (!isCallee) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      current = await markAccepted(call.callId, req.user.id);
      if (current?.status === 'accepted') await syncAnswered(current);
    } else if (body.status === 'connected') {
      current = await markConnected(call.callId);
      if (current?.status === 'connected') await syncAnswered(current);
    } else if (body.status === 'rejected') {
      if (!isCallee) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      await finishCall(call.callId, { reason: 'rejected', byUserId: req.user.id });
      current = await loadCall(call.callId);
    } else {
      await finishCall(call.callId, { reason: 'hangup', byUserId: req.user.id });
      current = await loadCall(call.callId);
    }

    res.json({ ok: true, ...callStatusPayload(current || call) });
  } catch (err) {
    next(err);
  }
});

/**
 * Agora voice credentials for one participant. Also used to renew the token
 * mid-call. A call placed by an older WebRTC-only build cannot be joined here,
 * so it is ended with `update_required` instead of ringing on forever.
 */
router.get('/:callId/agora', requireAuth, async (req, res, next) => {
  try {
    const call = await participantCall(req, res);
    if (!call) return;
    if (call.status === 'ended' || call.status === 'rejected') {
      return res.status(410).json({
        ok: false,
        error: 'CALL_ENDED',
        message: 'This call has already ended.',
        ...callStatusPayload(call),
      });
    }
    if (call.media !== 'agora') {
      await finishCall(call.callId, { reason: 'update_required', byUserId: req.user.id });
      return res.status(409).json({
        ok: false,
        error: 'UPDATE_REQUIRED',
        message: 'The other person is on an old version of the app. Ask them to update it.',
      });
    }
    await touchParticipant(call, req.user.id).catch(() => null);
    const peerUid =
      Number(call.callerId) === Number(req.user.id) ? call.calleeId : call.callerId;
    res.json({
      ok: true,
      ...agoraCredentials({ callId: call.callId, uid: req.user.id }),
      peerUid: Number(peerUid),
      heartbeatToken: signHeartbeatToken(call.callId, req.user.id),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:callId/config', requireAuth, async (req, res, next) => {
  try {
    const loaded = await loadCallForUser(String(req.params.callId || ''), req.user.id);
    if (loaded.error === 404) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    if (loaded.error === 403) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    if (loaded.row.media === 'agora') {
      // Only WebRTC-only builds ask for ICE servers; they cannot join an Agora call.
      await finishCall(loaded.row.callId, { reason: 'update_required', byUserId: req.user.id });
    }
    res.json({
      ok: true,
      iceServers: await getIceServers(),
      databaseURL:
        process.env.FIREBASE_DATABASE_URL ||
        `https://${process.env.FIREBASE_PROJECT_ID}-default-rtdb.firebaseio.com`,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:callId/signal', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const loaded = await loadCallForUser(callId, req.user.id);
    if (loaded.error === 404) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    if (loaded.error === 403) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await touchParticipant(loaded.row, req.user.id).catch(() => null);
    const ice = await query(
      `SELECT id, uid, candidate, sdp_mid AS sdpMid, sdp_mline_index AS sdpMLineIndex
       FROM call_ice_candidates
       WHERE call_id = :callId
       ORDER BY id ASC
       LIMIT 200`,
      { callId }
    );
    res.json({
      ok: true,
      status: loaded.row.status,
      endReason: loaded.row.endReason || null,
      offer: loaded.row.offerSdp
        ? { type: 'offer', sdp: loaded.row.offerSdp }
        : null,
      answer: loaded.row.answerSdp
        ? { type: 'answer', sdp: loaded.row.answerSdp }
        : null,
      ice,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:callId/offer', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const body = z.object({ sdp: z.string().min(10).max(20000) }).parse(req.body);
    const loaded = await loadCallForUser(callId, req.user.id);
    if (loaded.error === 404) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    if (loaded.error === 403) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    if (Number(loaded.row.callerId) !== Number(req.user.id)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await query(
      `UPDATE call_invites SET offer_sdp = :sdp WHERE call_id = :callId`,
      { sdp: body.sdp, callId }
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/:callId/answer', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const body = z.object({ sdp: z.string().min(10).max(20000) }).parse(req.body);
    const loaded = await loadCallForUser(callId, req.user.id);
    if (loaded.error === 404) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    if (loaded.error === 403) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    if (Number(loaded.row.calleeId) !== Number(req.user.id)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await query(
      `UPDATE call_invites SET answer_sdp = :sdp WHERE call_id = :callId`,
      { sdp: body.sdp, callId }
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/:callId/ice', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const body = z
      .object({
        candidate: z.string().min(1).max(1000),
        sdpMid: z.string().max(64).nullable().optional(),
        sdpMLineIndex: z.number().int().nullable().optional(),
      })
      .parse(req.body);
    const loaded = await loadCallForUser(callId, req.user.id);
    if (loaded.error === 404) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    if (loaded.error === 403) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    await query(
      `INSERT INTO call_ice_candidates
         (call_id, uid, candidate, sdp_mid, sdp_mline_index)
       VALUES
         (:callId, :uid, :candidate, :sdpMid, :sdpMLineIndex)`,
      {
        callId,
        uid: String(req.user.id),
        candidate: body.candidate,
        sdpMid: body.sdpMid ?? null,
        sdpMLineIndex:
          body.sdpMLineIndex == null ? null : Number(body.sdpMLineIndex),
      }
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
