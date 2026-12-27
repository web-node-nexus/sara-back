const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const { query } = require('../../config/db');
const { requireAuth } = require('../../middleware/auth');
const {
  getFirebaseAdmin,
  sendCallPush,
} = require('../../services/pushNotifications');
const { getAppSettings, supportPublicConfig } = require('../../services/appSettings');
const { getIceServers } = require('../../services/iceServers');
const {
  isUserSupportBlocked,
  ensureSupportBlocksTable,
} = require('../../services/supportBlocks');

const router = express.Router();
const RING_WINDOW_MS = 90 * 1000;

async function pruneStaleIncoming(userId) {
  const admin = getFirebaseAdmin();
  if (!admin || !userId) return;
  try {
    const snap = await admin.database().ref(`incoming/${userId}`).get();
    const val = snap.val() || {};
    const cutoff = Date.now() - RING_WINDOW_MS;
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
       KEY idx_call_ice_call_id (call_id, id)
     )`
  );
  signalingReady = true;
}

async function loadCallForUser(callId, userId) {
  await ensureCallSignalingSchema();
  const rows = await query(
    `SELECT call_id AS callId, status, caller_id AS callerId,
            callee_id AS calleeId, caller_name AS callerName,
            thread_id AS threadId, offer_sdp AS offerSdp, answer_sdp AS answerSdp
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
    void pruneStaleIncoming(req.user.id);
    const rows = await query(
      `SELECT call_id AS callId, thread_id AS threadId,
              caller_id AS callerId, callee_id AS calleeId,
              caller_name AS callerName, status, created_at AS createdAt
       FROM call_invites
       WHERE callee_id = :me AND status = 'ringing'
         AND created_at > (NOW() - INTERVAL 90 SECOND)
         AND caller_id NOT IN (SELECT user_id FROM support_user_blocks)
       ORDER BY created_at DESC
       LIMIT 5`,
      { me: req.user.id }
    );
    res.json({ ok: true, items: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * Start a 1:1 call on a chat thread.
 * Player → claimed/assigned provider (or any active provider).
 * Provider → thread's player.
 */
router.post('/', requireAuth, async (req, res, next) => {
  try {
    await ensureCallSignalingSchema();
    const body = z
      .object({
        threadId: z.number().int().positive(),
      })
      .parse(req.body);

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
          message: 'Support ne aapko block kar diya hai. Call nahi lag sakti.',
        });
      }
      if (thread.user_id !== req.user.id) {
        return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
      }
      calleeId =
        thread.claimed_provider_id || thread.provider_id || null;
      if (!calleeId) {
        const providers = await query(
          `SELECT id FROM users
           WHERE role = 'provider' AND status = 'active'
           ORDER BY id ASC LIMIT 1`
        );
        calleeId = providers[0]?.id || null;
      }
      if (!calleeId) {
        return res.status(400).json({
          ok: false,
          error: 'NO_PROVIDER',
          message: 'No provider is available',
        });
      }
    } else if (isProvider) {
      calleeId = thread.user_id;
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
         (call_id, thread_id, caller_id, callee_id, caller_name, status)
       VALUES
         (:callId, :threadId, :callerId, :calleeId, :callerName, 'ringing')`,
      {
        callId,
        threadId: thread.id,
        callerId,
        calleeId,
        callerName: invite.callerName,
      }
    );

    // RTDB invite + call room (best-effort — used for WebRTC signaling)
    const admin = getFirebaseAdmin();
    if (admin) {
      try {
        await admin
          .database()
          .ref(`incoming/${calleeId}/${callId}`)
          .set(invite);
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
      } catch (err) {
        console.error('[call] rtdb invite:', err.message);
      }
    }

    await sendCallPush({
      recipientUserId: calleeId,
      title: 'Incoming call',
      body: `${caller?.name || 'Someone'} calling…`,
      callId,
      threadId: thread.id,
      callerId,
      callerName: caller?.name || 'Caller',
    }).catch((err) => console.error('[call] push:', err.message));

    res.status(201).json({
      ok: true,
      callId,
      threadId: thread.id,
      callerId,
      calleeId,
      peerName: callee.name,
      peerRole: callee.role,
      iceServers: await getIceServers(),
      databaseURL:
        process.env.FIREBASE_DATABASE_URL ||
        `https://${process.env.FIREBASE_PROJECT_ID}-default-rtdb.firebaseio.com`,
    });
  } catch (err) {
    next(err);
  }
});

/** Clear ringing invite (accept / reject) */
router.post('/:callId/clear-invite', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    await query(
      `UPDATE call_invites
       SET status = 'accepted'
       WHERE call_id = :callId AND callee_id = :me AND status = 'ringing'`,
      { callId, me: req.user.id }
    ).catch(() => null);

    const admin = getFirebaseAdmin();
    if (admin && callId) {
      await admin
        .database()
        .ref(`incoming/${req.user.id}/${callId}`)
        .remove()
        .catch(() => null);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Reject invite */
router.post('/:callId/reject', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    await query(
      `UPDATE call_invites
       SET status = 'rejected'
       WHERE call_id = :callId AND callee_id = :me`,
      { callId, me: req.user.id }
    ).catch(() => null);

    const admin = getFirebaseAdmin();
    if (admin && callId) {
      await admin
        .database()
        .ref(`calls/${callId}/meta`)
        .update({ status: 'rejected', endedAt: Date.now() })
        .catch(() => null);
      await admin
        .database()
        .ref(`incoming/${req.user.id}/${callId}`)
        .remove()
        .catch(() => null);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** End call + clear callee invite */
router.post('/:callId/end', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    await query(
      `UPDATE call_invites SET status = 'ended' WHERE call_id = :callId`,
      { callId }
    ).catch(() => null);

    const admin = getFirebaseAdmin();
    if (admin && callId) {
      const snap = await admin.database().ref(`calls/${callId}/meta`).get();
      const meta = snap.val() || {};
      await admin
        .database()
        .ref(`calls/${callId}/meta`)
        .update({ status: 'ended', endedAt: Date.now() })
        .catch(() => null);
      const calleeId = meta.calleeId;
      if (calleeId) {
        await admin
          .database()
          .ref(`incoming/${calleeId}/${callId}`)
          .remove()
          .catch(() => null);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Get call status (API poll fallback) */
router.get('/:callId/status', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const rows = await query(
      `SELECT call_id AS callId, status, caller_id AS callerId,
              callee_id AS calleeId, caller_name AS callerName,
              thread_id AS threadId, created_at AS createdAt
       FROM call_invites WHERE call_id = :callId LIMIT 1`,
      { callId }
    );
    if (!rows[0]) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const row = rows[0];
    if (
      Number(row.callerId) !== Number(req.user.id) &&
      Number(row.calleeId) !== Number(req.user.id)
    ) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    res.json({ ok: true, ...row });
  } catch (err) {
    next(err);
  }
});

/** Update call status (accepted / connected) without Firebase */
router.post('/:callId/status', requireAuth, async (req, res, next) => {
  try {
    const callId = String(req.params.callId || '');
    const body = z
      .object({
        status: z.enum(['accepted', 'connected', 'rejected', 'ended']),
      })
      .parse(req.body);

    const rows = await query(
      `SELECT caller_id AS callerId, callee_id AS calleeId
       FROM call_invites WHERE call_id = :callId LIMIT 1`,
      { callId }
    );
    if (!rows[0]) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const row = rows[0];
    if (
      Number(row.callerId) !== Number(req.user.id) &&
      Number(row.calleeId) !== Number(req.user.id)
    ) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }

    await query(
      `UPDATE call_invites SET status = :status WHERE call_id = :callId`,
      { callId, status: body.status }
    );

    const admin = getFirebaseAdmin();
    if (admin) {
      await admin
        .database()
        .ref(`calls/${callId}/meta`)
        .update({ status: body.status, updatedAt: Date.now() })
        .catch(() => null);
      if (body.status === 'accepted' || body.status === 'connected') {
        await admin
          .database()
          .ref(`incoming/${row.calleeId}/${callId}`)
          .remove()
          .catch(() => null);
      }
    }

    res.json({ ok: true, status: body.status });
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
