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
const cache = require('../config/redis');
const { publishToAudience } = require('./liveEvents');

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

/**
 * FCM holds a notification back while it downloads the attached image, so
 * time-critical alerts (chat, results, calls) go out without one.
 */
function imageFor(channelId) {
  return headsUpChannel(channelId) === 'account_max' ? brandImageUrl() : '';
}

function highPriorityAndroid(channelId, extra = {}) {
  const imageUrl = imageFor(channelId);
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
      ...(imageUrl ? { imageUrl } : {}),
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
  if (!invalidTokens.length) return;
  const params = Object.fromEntries(invalidTokens.map((t, i) => [`t${i}`, t]));
  const list = invalidTokens.map((_, i) => `:t${i}`).join(',');
  await query(`UPDATE device_tokens SET is_active = 0 WHERE token IN (${list})`, params);
}

const TRANSIENT_FCM_ERRORS = new Set([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/unknown-error',
  'app/network-error',
  'app/network-timeout',
]);
const RETRY_DELAYS_MS = [400, 1500];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Multicast with a short retry for transient FCM failures. */
async function deliver(admin, tokens, message, label) {
  let pending = tokens;
  let sent = 0;
  let lastError = null;
  for (let attempt = 0; pending.length && attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
    try {
      const result = await admin
        .messaging()
        .sendEachForMulticast({ ...message, tokens: pending });
      sent += result.successCount;
      deactivateInvalidTokens(pending, result.responses).catch((err) =>
        console.error('[fcm] token cleanup:', err.message)
      );
      const retry = [];
      result.responses.forEach((resp, idx) => {
        if (!resp.error) return;
        lastError = resp.error;
        if (TRANSIENT_FCM_ERRORS.has(resp.error.code)) retry.push(pending[idx]);
      });
      pending = retry;
    } catch (err) {
      lastError = err;
      if (!TRANSIENT_FCM_ERRORS.has(err.code)) break;
    }
  }
  if (lastError) {
    console.warn(`[fcm] ${label}: ${lastError.code || ''} ${lastError.message || ''}`);
  }
  return { sent, failed: tokens.length - sent };
}

/** Fetch the FCM access token at boot so the first push is not delayed. */
function warmUpPush() {
  const admin = getFirebaseAdmin();
  if (!admin) return;
  Promise.resolve()
    .then(() => admin.app().options.credential.getAccessToken())
    .catch((err) => console.warn('[fcm] warm-up failed:', err.message));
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
  const admin = getFirebaseAdmin();
  const [allowed, tokens] = await Promise.all([
    canNotify(recipientUserId, kind),
    admin ? getActiveTokensForUser(recipientUserId) : [],
  ]);
  if (!allowed) return { sent: 0, skipped: 'disabled' };
  if (!admin) return { sent: 0, skipped: 'no_firebase' };
  if (!tokens.length) return { sent: 0, skipped: 'no_tokens' };

  const stringData = {};
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    stringData[k] = String(v);
  }

  const imageUrl = imageFor(channelId);
  const payload = {
    notification: {
      title: title || 'SARA 555',
      body: body || '',
      ...(imageUrl ? { imageUrl } : {}),
    },
    data: stringData,
    android: {
      ...highPriorityAndroid(channelId),
      priority: androidPriority === 'normal' ? 'high' : androidPriority || 'high',
    },
    apns: highPriorityApns(),
  };

  const label = `user ${recipientUserId} (${stringData.type || 'generic'})`;
  const result = await deliver(admin, tokens, payload, label);
  console.log(`[fcm] Sent ${result.sent}/${tokens.length} → ${label}`);
  return result;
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
  messageId,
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
      messageId: messageId || '',
      title: title || 'New message',
      preview: body || 'You have a new message',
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
function resultNotificationCopy({ kind, marketName, result }) {
  let title = String(marketName || 'Game').trim().toUpperCase();
  title = title
    .replace(/^(.+?)\s+-\s+JACKPOT$/, '$1 - JACKPOT')
    .replace(/^(.+?)\s+JACKPOT$/, '$1 - JACKPOT')
    .replace(/^(.+?)\s+-\s+STARLINE$/, '$1 - STARLINE')
    .replace(/^(.+?)\s+STARLINE$/, '$1 - STARLINE');
  if (kind === 'jackpot' && !/JACKPOT/.test(title)) {
    title = `${title} - JACKPOT`;
  }
  if (kind === 'starline' && !/STARLINE/.test(title)) {
    title = `${title} - STARLINE`;
  }
  return {
    title,
    body: String(result || '').trim(),
  };
}

async function sendToTokenList({
  tokens,
  title,
  body,
  data = {},
  channelId = 'results',
  androidTag,
  threadId,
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

  const imageUrl = imageFor(channelId);
  const androidExtra = {};
  if (androidTag) androidExtra.tag = String(androidTag);
  const message = {
    notification: {
      title: title || 'SARA 555',
      body: body || '',
      ...(imageUrl ? { imageUrl } : {}),
    },
    data: stringData,
    android: highPriorityAndroid(channelId, androidExtra),
    apns: highPriorityApns(threadId ? { threadId: String(threadId) } : {}),
  };
  const chunks = [];
  for (let i = 0; i < list.length; i += 500) chunks.push(list.slice(i, i + 500));
  const results = await Promise.all(
    chunks.map((chunk) => deliver(admin, chunk, message, stringData.type || 'multicast'))
  );
  return mergeResults(...results);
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
  // Open apps refetch on this signal, so the cached list must already be gone.
  await cache.del('markets:v3');
  if (!(await isKindEnabled(resolvedKind))) {
    publishToAudience('players', {
      type: 'result_sync',
      kind: resolvedKind,
      marketId: marketId || '',
    });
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

  recentResultPushes.set(dedupeKey, Date.now());

  const kindLabel =
    resolvedKind === 'starline'
      ? 'Starline'
      : resolvedKind === 'jackpot'
        ? 'Jackpot'
        : 'Market';
  const copy = resultNotificationCopy({
    kind: resolvedKind,
    marketName: name,
    result: resultText,
  });
  const title = copy.title;
  const body = copy.body;
  const data = {
    type: `${resolvedKind}_result`,
    kind: resolvedKind,
    marketId: marketId || '',
    marketName: name,
    result: resultText,
    resultDate: resultDate || '',
    title,
    preview: body,
  };
  publishToAudience('players', data);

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

  const out = await sendToTokenList({
    tokens,
    title,
    body,
    channelId: 'results',
    data,
    androidTag: `result-${marketId || name}`,
    threadId: 'results',
  });
  if (!out.sent && out.failed) recentResultPushes.delete(dedupeKey);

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
  warmUpPush,
};
