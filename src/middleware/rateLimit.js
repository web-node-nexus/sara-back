const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { config } = require('../config/env');

const WINDOW_MS = 60_000;
const CALL_PATH = /^\/v1\/calls(\/|$)/;
const HEARTBEAT_PATH = /^\/v1\/calls\/([^/]+)\/heartbeat\/?$/;
const LIVE_PATH = /^\/v1\/notifications\/live\/?$/;

/** User id from a validly signed access token, or null. */
function signedInUserId(req) {
  if (req.rateLimitUser !== undefined) return req.rateLimitUser;
  const header = req.headers.authorization || '';
  let id = null;
  if (header.startsWith('Bearer ')) {
    try {
      id = jwt.verify(header.slice(7), config.jwt.accessSecret).sub ?? null;
    } catch {
      id = null;
    }
  }
  const beat = id == null && HEARTBEAT_PATH.exec(req.path);
  if (beat && req.body?.userId && req.body?.token) {
    // Required lazily: the lifecycle service pulls in Firebase.
    const { verifyHeartbeatToken } = require('../services/callLifecycle');
    if (verifyHeartbeatToken(beat[1], req.body.userId, req.body.token)) {
      id = Number(req.body.userId);
    }
  }
  req.rateLimitUser = id;
  return id;
}

function isRealtime(req) {
  return (CALL_PATH.test(req.path) || LIVE_PATH.test(req.path)) && signedInUserId(req) != null;
}

const common = { windowMs: WINDOW_MS, standardHeaders: true, legacyHeaders: false };

const ipLimiter = rateLimit({ ...common, max: 180, skip: isRealtime });

/**
 * Calls and the live feed get their own per-account budget, so other phones
 * sharing the same IP (Wi-Fi, carrier NAT) cannot starve an active call.
 */
const realtimeLimiter = rateLimit({
  ...common,
  max: 240,
  skip: (req) => !isRealtime(req),
  keyGenerator: (req) => `user:${signedInUserId(req)}`,
});

module.exports = { apiRateLimit: [ipLimiter, realtimeLimiter] };
