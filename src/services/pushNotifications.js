/**
 * Firebase Cloud Messaging — chat, calls, and admin activity alerts.
 *
 * Requires env:
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_CLIENT_EMAIL
 *   FIREBASE_PRIVATE_KEY   (use \n for newlines in .env)
 */

const { config } = require('../config/env');
const { query } = require('../config/db');
const { isKindEnabled } = require('./notificationSettings');
const { ensureCallSchema } = require('./callSchema');
const { ensureNotificationsEnabledColumn } = require('./userNotificationPrefs');
const { canNotify, canRing } = require('./notificationAccess');
const { isListedMarket } = require('../utils/listedMarkets');

let firebaseAdmin = null;
let initAttempted = false;

function getFirebaseAdmin() {
  if (initAttempted) return firebaseAdmin;
  initAttempted = true;

  const { projectId, clientEmail, privateKey } = config.firebase;
  if (!projectId || !clientEmail || !privateKey) {
    console.warn('[fcm] Firebase credentials missing — push disabled');
    return null;
  }

  try {
    // eslint-disable-next-line global-require
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId,
          clientEmail,
          privateKey: privateKey.replace(/\\n/g, '\n'),
        }),
        databaseURL:
          process.env.FIREBASE_DATABASE_URL ||
          `https://${projectId}-default-rtdb.firebaseio.com`,
      });
    }
    firebaseAdmin = admin;
    console.log('[fcm] Firebase Admin initialized');
  } catch (err) {
    console.error('[fcm] Firebase init failed:', err.message);
    firebaseAdmin = null;
  }

  return firebaseAdmin;
}

function brandImageUrl() {
  const base = String(config.publicBaseUrl || '').replace(/\/$/, '');
  if (!base || /127\.0\.0\.1|localhost/i.test(base)) return '';
  return `${base}/brand/sara555-logo.png`;
}

/** Android cannot raise an existing channel's importance, so heads-up uses new IDs. */
function headsUpChannel(channelId) {
  const map = {
    chat: 'chat_max',
    calls: 'calls_max',
    account: 'account_max',
    results: 'results_max',
    chat_max: 'chat_max',
    calls_max: 'calls_max',
    account_max: 'account_max',
    results_max: 'results_max',
  };
  return map[channelId] || 'account_max';
}

function highPriorityAndroid(channelId, extra = {}) {
  return {
    priority: 'high',
    ttl: 60 * 60 * 1000,
    notification: {
      channelId: headsUpChannel(channelId),
      sound: 'default',
      priority: 'max',
      visibility: 'public',
      defaultSound: true,
      defaultVibrateTimings: true,
      notificationCount: 1,
      ...(brandImageUrl() ? { imageUrl: brandImageUrl() } : {}),
      ...extra,
    },
  };
}

function highPriorityApns(extraAps = {}) {
  return {
    headers: {
      'apns-priority': '10',
      'apns-push-type': 'alert',
    },
    payload: {
      aps: {
        sound: 'default',
        badge: 1,
        interruptionLevel: 'time-sensitive',
        ...extraAps,
      },
    },
  };
}

async function getActiveTokensForUser(userId) {
  const rows = await query(
    `SELECT token FROM device_tokens
     WHERE user_id = :userId AND is_active = 1`,
    { userId }
  );
  return rows.map((r) => r.token).filter(Boolean);
}

async function deactivateInvalidTokens(tokens, responses) {
  const invalidTokens = [];
  responses.forEach((resp, idx) => {
    if (
      resp.error &&
      (resp.error.code === 'messaging/invalid-registration-token' ||
        resp.error.code === 'messaging/registration-token-not-registered')
    ) {
      invalidTokens.push(tokens[idx]);
    }
  });
  for (const token of invalidTokens) {
    await query(
      `UPDATE device_tokens SET is_active = 0 WHERE token = :token`,
      { token }
    );
  }
}

/**
 * Generic multicast to a user's active devices.
 */
async function sendToUser({
  recipientUserId,
  title,
  body,
  data = {},
  channelId = 'account',
  androidPriority = 'high',
  kind = 'admin',
}) {
  if (!(await canNotify(recipientUserId, kind))) {
    return { sent: 0, skipped: 'disabled' };
  }
  const admin = getFirebaseAdmin();
  if (!admin) return { sent: 0, skipped: 'no_firebase' };

  const tokens = await getActiveTokensForUser(recipientUserId);
  if (!tokens.length) return { sent: 0, skipped: 'no_tokens' };

  const stringData = {};
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    stringData[k] = String(v);
  }

  const payload = {
    tokens,
    notification: {
      title: title || 'SARA 555',
      body: body || '',
      ...(brandImageUrl() ? { imageUrl: brandImageUrl() } : {}),
    },
    data: stringData,
    android: {
      ...highPriorityAndroid(channelId),
      priority: androidPriority === 'normal' ? 'high' : androidPriority || 'high',
    },
    apns: highPriorityApns(),
  };

  try {
    const result = await admin.messaging().sendEachForMulticast(payload);
    await deactivateInvalidTokens(tokens, result.responses);
    console.log(
      `[fcm] Sent ${result.successCount}/${tokens.length} → user ${recipientUserId} (${stringData.type || 'generic'})`
    );
    return { sent: result.successCount, failed: result.failureCount };
  } catch (err) {
    console.error('[fcm] send failed:', err.message);
    return { sent: 0, error: err.message };
  }
}

/**
 * Send a chat push notification to all active devices of a user.
 */
async function sendChatPush({
  recipientUserId,
  title,
  body,
  threadId,
  senderRole,
  userId,
  userName,
}) {
  return sendToUser({
    recipientUserId,
    title: title || 'New message',
    body: body || 'You have a new message',
    channelId: 'chat',
    kind: 'message',
    data: {
      type: 'chat',
      threadId,
      senderRole: senderRole || '',
      userId: userId || '',
      userName: userName || '',
    },
  });
}

function stringifyData(data) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v == null) continue;
    out[k] = String(v);
  }
  return out;
}

/**
 * Devices running the native call UI receive data-only pushes (the app renders
 * a full-screen ringing notification itself); older builds still need a
 * system-rendered notification block.
 */
async function getCallTokensForUser(userId) {
  await ensureCallSchema();
  const rows = await query(
    `SELECT token, call_ui AS callUi FROM device_tokens
     WHERE user_id = :userId AND is_active = 1`,
    { userId }
  );
  const native = [];
  const legacy = [];
  for (const row of rows) {
    if (!row.token) continue;
    (Number(row.callUi) === 1 ? native : legacy).push(row.token);
  }
  return { native, legacy };
}

async function multicast(admin, tokens, message, label) {
  if (!tokens.length) return { sent: 0, failed: 0 };
  try {
    const result = await admin
      .messaging()
      .sendEachForMulticast({ ...message, tokens });
    await deactivateInvalidTokens(tokens, result.responses);
    console.log(`[fcm] ${label} ${result.successCount}/${tokens.length}`);
    return { sent: result.successCount, failed: result.failureCount };
  } catch (err) {
    console.error(`[fcm] ${label} failed:`, err.message);
    return { sent: 0, failed: tokens.length, error: err.message };
  }
}

function mergeResults(...results) {
  return results.reduce(
    (acc, r) => ({
      sent: acc.sent + (r.sent || 0),
      failed: acc.failed + (r.failed || 0),
    }),
    { sent: 0, failed: 0 }
  );
}

/** Incoming call push (high priority, expires with the ring window). */
async function sendCallPush({
  recipientUserId,
  title,
  body,
  callId,
  threadId,
  callerId,
  callerName,
  ringTimeoutMs = 45 * 1000,
  declineToken,
}) {
  if (!(await canRing(recipientUserId))) {
    return { sent: 0, skipped: 'disabled' };
  }
  const admin = getFirebaseAdmin();
  if (!admin) return { sent: 0, skipped: 'no_firebase' };

  const { native, legacy } = await getCallTokensForUser(recipientUserId);
  if (!native.length && !legacy.length) return { sent: 0, skipped: 'no_tokens' };

  const ttl = Math.max(5000, Number(ringTimeoutMs) || 45000);
  const data = stringifyData({
    type: 'incoming_call',
    callId,
    threadId: threadId || '',
    callerId: callerId || '',
    callerName: callerName || 'Caller',
    ringTimeoutMs: ttl,
    sentAt: Date.now(),
  });
  const label = `call push → user ${recipientUserId}`;

  const nativeResult = await multicast(
    admin,
    native,
    {
      data: { ...data, ...stringifyData({ declineToken }) },
      android: { priority: 'high', ttl },
    },
    `${label} (native)`
  );
  const legacyResult = await multicast(
    admin,
    legacy,
    {
      notification: {
        title: title || 'Incoming call',
        body: body || 'Someone is calling…',
      },
      data,
      android: { ...highPriorityAndroid('calls', { sticky: true }), ttl },
      apns: highPriorityApns({ contentAvailable: true }),
    },
    `${label} (legacy)`
  );
  return mergeResults(nativeResult, legacyResult);
}

/**
 * Stop the ringing UI on the callee's devices. When `missed` is set the
 * device also shows a "Missed voice call" notification.
 */
async function sendCallEndedPush({
  recipientUserId,
  callId,
  threadId,
  callerName,
  missed: missedInput,
}) {
  // Always stop a ringing screen; only report "missed" to people who may be rung.
  const missed = !!missedInput && (await canRing(recipientUserId));
  const admin = getFirebaseAdmin();
  if (!admin) return { sent: 0, skipped: 'no_firebase' };

  const { native, legacy } = await getCallTokensForUser(recipientUserId);
  const name = callerName || 'Caller';
  const label = `call ended push → user ${recipientUserId}`;

  const nativeResult = await multicast(
    admin,
    native,
    {
      data: stringifyData({
        type: 'call_ended',
        callId,
        threadId: threadId || '',
        callerName: name,
        missed: missed ? '1' : '0',
      }),
      android: { priority: 'high', ttl: 10 * 60 * 1000 },
    },
    `${label} (native)`
  );
  if (!missed) return nativeResult;

  const legacyResult = await multicast(
    admin,
    legacy,
    {
      notification: { title: 'Missed voice call', body: name },
      data: stringifyData({ type: 'chat', threadId: threadId || '', callId }),
      android: highPriorityAndroid('chat'),
      apns: highPriorityApns(),
    },
    `${label} (legacy)`
  );
  return mergeResults(nativeResult, legacyResult);
}

/**
 * Admin did something on a player account. `kind` ties money movements to the
 * admin Deposit / Withdraw toggles; account changes use 'admin' (always on).
 */
async function sendAdminActivityPush({
  recipientUserId,
  title,
  body,
  activity,
  kind = 'admin',
  extra = {},
}) {
  return sendToUser({
    recipientUserId,
    title: title || 'Account update',
    body: body || 'Your account was updated by admin',
    channelId: 'account',
    kind,
    data: {
      type: 'admin_activity',
      activity: activity || 'update',
      ...extra,
    },
  });
}

/** Non-blocking helper for routes */
function notifyAdminActivity(recipientUserId, opts) {
  if (!recipientUserId) return;
  sendAdminActivityPush({
    recipientUserId,
    ...opts,
  }).catch((err) =>
    console.error('[fcm] admin activity push:', err.message)
  );
}

/**
 * Multicast to a list of FCM tokens (chunks of 500).
 */
async function sendToTokenList({
  tokens,
  title,
  body,
  data = {},
  channelId = 'results',
}) {
  const admin = getFirebaseAdmin();
  if (!admin) return { sent: 0, skipped: 'no_firebase' };
  const list = (tokens || []).filter(Boolean);
  if (!list.length) return { sent: 0, skipped: 'no_tokens' };

  const stringData = {};
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    stringData[k] = String(v);
  }

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    try {
      const result = await admin.messaging().sendEachForMulticast({
        tokens: chunk,
        notification: {
          title: title || 'SARA 555',
          body: body || '',
          ...(brandImageUrl() ? { imageUrl: brandImageUrl() } : {}),
        },
        data: stringData,
        android: highPriorityAndroid(channelId),
        apns: highPriorityApns(),
      });
      await deactivateInvalidTokens(chunk, result.responses);
      sent += result.successCount;
      failed += result.failureCount;
    } catch (err) {
      console.error('[fcm] multicast failed:', err.message);
      failed += chunk.length;
    }
  }
  return { sent, failed };
}

/**
 * Market / Starline / Jackpot result — notify all players with active device tokens.
 */
function detectResultKind({ kind, marketId, marketName }) {
  if (kind === 'market' || kind === 'starline' || kind === 'jackpot') {
    return kind;
  }
  const hay = `${marketId || ''} ${marketName || ''}`.toLowerCase();
  if (hay.includes('starline')) return 'starline';
  if (hay.includes('jackpot')) return 'jackpot';
  return 'market';
}

const recentResultPushes = new Map();

function resultPushKey({ kind, marketId, marketName, result, resultDate }) {
  const normalized = String(result || '')
    .replace(/\s+/g, '')
    .replace(/–/g, '-')
    .toLowerCase();
  return [
    kind || '',
    marketId || marketName || '',
    resultDate || '',
    normalized,
  ].join('|');
}

async function notifyResultToAllPlayers({
  kind,
  marketId,
  marketName,
  result,
  resultDate,
}) {
  const resolvedKind = detectResultKind({ kind, marketId, marketName });
  if (!(await isKindEnabled(resolvedKind))) {
    console.warn(`[fcm] result push skipped — ${resolvedKind} notifications disabled`);
    return { sent: 0, skipped: 'disabled' };
  }

  // Main-market pushes only for listed admin/seed games.
  // Starline / jackpot keep their own result alerts.
  if (resolvedKind === 'market') {
    const rows = await query(
      `SELECT id, source FROM markets WHERE id = :id LIMIT 1`,
      { id: String(marketId || '') }
    );
    if (!isListedMarket(rows[0])) {
      console.warn(
        `[fcm] result push skipped — ${marketName || marketId} is not a listed market`
      );
      return { sent: 0, skipped: 'unlisted_market' };
    }
  }
  const name = String(marketName || marketId || 'Game').trim();
  const resultText = String(result || '').trim();
  if (!resultText) return { sent: 0, skipped: 'no_result' };

  const dedupeKey = resultPushKey({
    kind: resolvedKind,
    marketId,
    marketName: name,
    result: resultText,
    resultDate,
  });
  const lastSent = recentResultPushes.get(dedupeKey) || 0;
  if (Date.now() - lastSent < 12 * 60 * 60 * 1000) {
    return { sent: 0, skipped: 'duplicate' };
  }

  await ensureNotificationsEnabledColumn();
  const rows = await query(
    `SELECT DISTINCT dt.token
     FROM device_tokens dt
     INNER JOIN users u ON u.id = dt.user_id
     WHERE dt.is_active = 1
       AND u.role = 'player'
       AND u.status = 'active'
       AND COALESCE(u.notifications_enabled, 1) = 1`
  );
  const tokens = rows.map((r) => r.token).filter(Boolean);
  if (!tokens.length) {
    console.warn(`[fcm] result push skipped — no player tokens for ${name}`);
    return { sent: 0, skipped: 'no_tokens' };
  }

  const kindLabel =
    resolvedKind === 'starline'
      ? 'Starline'
      : resolvedKind === 'jackpot'
        ? 'Jackpot'
        : 'Market';

  recentResultPushes.set(dedupeKey, Date.now());

  const out = await sendToTokenList({
    tokens,
    title: `${kindLabel} Result`,
    body: `${name}: ${resultText}`,
    channelId: 'results',
    data: {
      type: `${resolvedKind}_result`,
      kind: resolvedKind,
      marketId: marketId || '',
      marketName: name,
      result: resultText,
      resultDate: resultDate || '',
    },
  });

  console.log(
    `[fcm] ${kindLabel} result ${name}=${resultText} → ${out.sent}/${tokens.length} devices`
  );

  return out;
}

/** @deprecated prefer notifyResultToAllPlayers — kept for scrape callers */
async function notifyMarketResult(opts) {
  return notifyResultToAllPlayers(opts);
}

/** Fire-and-forget result push (market / starline / jackpot) */
function notifyResultToAllPlayersAsync(opts) {
  notifyResultToAllPlayers(opts).catch((err) =>
    console.error('[fcm] result push:', err.message)
  );
}

/** Fire-and-forget market result push */
function notifyMarketResultAsync(opts) {
  notifyResultToAllPlayersAsync(opts);
}

module.exports = {
  sendToUser,
  sendToTokenList,
  sendChatPush,
  sendCallPush,
  sendCallEndedPush,
  sendAdminActivityPush,
  notifyAdminActivity,
  notifyMarketResult,
  notifyMarketResultAsync,
  notifyResultToAllPlayers,
  notifyResultToAllPlayersAsync,
  detectResultKind,
  getFirebaseAdmin,
};
