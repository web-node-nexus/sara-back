const jwt = require('jsonwebtoken');
const { config } = require('../config/env');
const { accessDenial, deletedDenial, loadUserAccess } = require('../services/accountAccess');
const {
  sessionReplacedDenial,
  deviceIdFromReq,
  loadPlayerSession,
  sessionMismatch,
} = require('../services/playerSession');

function signAccess(payload) {
  return jwt.sign(payload, config.jwt.accessSecret, {
    expiresIn: config.jwt.accessTtl,
  });
}

function signRefresh(payload) {
  return jwt.sign(payload, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshTtl,
  });
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
  }
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwt.accessSecret);
    req.user = {
      id: decoded.sub,
      role: decoded.role,
      loginId: decoded.loginId,
    };
  } catch {
    return res.status(401).json({ ok: false, error: 'INVALID_TOKEN' });
  }

  const allowBlocked = req.authAllowBlocked === true;
  if (req.user.role === 'player') {
    try {
      const user = await loadUserAccess(req.user.id);
      if (!allowBlocked) {
        const denial = user ? accessDenial(user) : deletedDenial();
        if (denial) {
          return res.status(denial.status).json(denial.body);
        }
      }
      const session = await loadPlayerSession(req.user.id);
      if (sessionMismatch(session, decoded, deviceIdFromReq(req))) {
        const replaced = sessionReplacedDenial();
        return res.status(replaced.status).json(replaced.body);
      }
    } catch (err) {
      return next(err);
    }
  }
  return next();
}

function requireAuthAllowBlocked(req, res, next) {
  req.authAllowBlocked = true;
  return requireAuth(req, res, next);
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: 'FORBIDDEN' });
    }
    return next();
  };
}

module.exports = {
  signAccess,
  signRefresh,
  requireAuth,
  requireAuthAllowBlocked,
  requireRole,
};
