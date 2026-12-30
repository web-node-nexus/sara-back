const express = require('express');
const bcrypt = require('bcryptjs');
const { getAppSettings } = require('../../services/appSettings');
const { creditWelcomeBonus } = require('../../services/welcomeBonus');
const {
  beginPlayerSession,
  deviceIdFromReq,
  loadPlayerSession,
  sessionMismatch,
  sessionReplacedDenial,
} = require('../../services/playerSession');
const { publishToUsers } = require('../../services/liveEvents');
const crypto = require('crypto');
const { z } = require('zod');
const { query } = require('../../config/db');
const { config } = require('../../config/env');
const {
  signAccess,
  signRefresh,
  requireAuth,
  requireAuthAllowBlocked,
} = require('../../middleware/auth');
const {
  accessDenial,
  deletedDenial,
  loadUserAccess,
  ensureAccountAccessSchema,
  markPending,
} = require('../../services/accountAccess');
const {
  sendSmsOtp,
  hashOtp,
  generateOtp,
  normalizePhone,
} = require('./otp');

const router = express.Router();

const REGISTRATION_CLOSED = {
  ok: false,
  error: 'REGISTRATION_CLOSED',
  message: 'Registration is closed. Please contact support.',
};

async function assertRegistrationOpen(res) {
  const settings = await getAppSettings();
  if (settings.registrationOpen === false) {
    res.status(403).json(REGISTRATION_CLOSED);
    return false;
  }
  return true;
}

async function issueTokens(user, req) {
  let sessionVersion;
  const deviceId = deviceIdFromReq(req);
  if (user.role === 'player') {
    sessionVersion = await beginPlayerSession(user.id, deviceId);
    publishToUsers([user.id], {
      type: 'session_replaced',
      deviceId: deviceId || null,
      sessionVersion,
    });
  }
  const payload = {
    sub: user.id,
    role: user.role,
    loginId: user.login_id,
  };
  if (sessionVersion != null) payload.sv = sessionVersion;
  const accessToken = signAccess(payload);
  const refreshToken = signRefresh(
    sessionVersion != null
      ? { sub: user.id, role: user.role, sv: sessionVersion }
      : { sub: user.id, role: user.role }
  );
  const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (:userId, :tokenHash, :expiresAt)`,
    { userId: user.id, tokenHash, expiresAt }
  );
  return { accessToken, refreshToken };
}

async function enrichAdminUser(user) {
  const base = {
    id: user.id,
    loginId: user.login_id || user.loginId,
    name: user.name,
    role: user.role,
    phone: user.phone,
  };
  if (user.role !== 'admin') return base;
  try {
    const { loadScreens, ADMIN_SCREEN_KEYS } = require('../admin/staff');
    const rows = await query(
      `SELECT COALESCE(is_superadmin, 0) AS isSuperadmin
       FROM users WHERE id = :id LIMIT 1`,
      { id: user.id }
    );
    const isSuperadmin = !!Number(rows[0]?.isSuperadmin);
    const screens = isSuperadmin
      ? ADMIN_SCREEN_KEYS
      : await loadScreens(user.id);
    return { ...base, isSuperadmin, screens };
  } catch {
    return { ...base, isSuperadmin: false, screens: [] };
  }
}

function publicUser(user) {
  return {
    id: user.id,
    loginId: user.login_id,
    name: user.name,
    role: user.role,
    phone: user.phone,
  };
}

/** Step 1: number daalo — naya = OTP, purana = password */
router.post('/check-phone', async (req, res, next) => {
  try {
    const phone = normalizePhone(req.body.phone || req.body.mobile);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }
    await ensureAccountAccessSchema();
    const rows = await query(
      `SELECT id, role, status, block_kind AS blockKind FROM users
       WHERE phone = :phone OR login_id = :phone
       LIMIT 1`,
      { phone }
    );
    const user = rows[0];
    if (!user) {
      if (!(await assertRegistrationOpen(res))) return;
      return res.json({
        ok: true,
        exists: false,
        next: 'otp',
        purpose: 'signup',
      });
    }
    const denial = accessDenial(user);
    if (denial) {
      return res.status(denial.status).json(denial.body);
    }
    return res.json({
      ok: true,
      exists: true,
      next: 'password',
      role: user.role,
    });
  } catch (err) {
    next(err);
  }
});

/** OTP bhejo — sirf signup (naya number) ya forgot */
router.post('/send-otp', async (req, res, next) => {
  try {
    const body = z
      .object({
        phone: z.string().optional(),
        mobile: z.string().optional(),
        purpose: z.enum(['signup', 'forgot']),
      })
      .parse(req.body);
    const phone = normalizePhone(body.phone || body.mobile);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }

    const rows = await query(
      `SELECT id FROM users WHERE phone = :phone OR login_id = :phone LIMIT 1`,
      { phone }
    );
    const exists = !!rows[0];

    if (body.purpose === 'signup' && exists) {
      return res.status(409).json({
        ok: false,
        error: 'ALREADY_REGISTERED',
        message: 'Number already registered — please log in with your password',
      });
    }
    if (body.purpose === 'signup' && !(await assertRegistrationOpen(res))) return;
    if (body.purpose === 'forgot' && !exists) {
      return res.status(404).json({
        ok: false,
        error: 'NOT_REGISTERED',
        message: 'This number is not registered',
      });
    }

    const otp = generateOtp();
    const codeHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + config.otp.ttlSeconds * 1000);

    await query(
      `UPDATE otp_codes SET consumed = 1
       WHERE phone = :phone AND purpose = :purpose AND consumed = 0`,
      { phone, purpose: body.purpose }
    );
    await query(
      `INSERT INTO otp_codes (phone, purpose, code_hash, expires_at)
       VALUES (:phone, :purpose, :codeHash, :expiresAt)`,
      { phone, purpose: body.purpose, codeHash, expiresAt }
    );

    const sent = await sendSmsOtp(phone, otp, body.purpose);
    res.json({
      ok: true,
      phone,
      purpose: body.purpose,
      expiresIn: config.otp.ttlSeconds,
      ...(config.otp.mock && config.env !== 'production'
        ? { debugOtp: sent.otp || otp }
        : {}),
    });
  } catch (err) {
    next(err);
  }
});

/** OTP verify → short-lived ticket (set/reset password ke liye) */
router.post('/verify-otp', async (req, res, next) => {
  try {
    const body = z
      .object({
        phone: z.string().optional(),
        mobile: z.string().optional(),
        otp: z.string().min(4).max(8),
        purpose: z.enum(['signup', 'forgot']),
      })
      .parse(req.body);
    const phone = normalizePhone(body.phone || body.mobile);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }
    if (body.purpose === 'signup' && !(await assertRegistrationOpen(res))) return;

    const rows = await query(
      `SELECT id, code_hash, attempts, expires_at, consumed
       FROM otp_codes
       WHERE phone = :phone AND purpose = :purpose AND consumed = 0
       ORDER BY id DESC LIMIT 1`,
      { phone, purpose: body.purpose }
    );
    const row = rows[0];
    if (!row) {
      return res.status(400).json({ ok: false, error: 'OTP_NOT_FOUND' });
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ ok: false, error: 'OTP_EXPIRED' });
    }
    if (row.attempts >= 5) {
      return res.status(429).json({ ok: false, error: 'OTP_TOO_MANY_ATTEMPTS' });
    }

    const ok = hashOtp(body.otp) === row.code_hash;
    await query(`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = :id`, {
      id: row.id,
    });
    if (!ok) {
      return res.status(400).json({ ok: false, error: 'OTP_INVALID' });
    }

    await query(`UPDATE otp_codes SET consumed = 1 WHERE id = :id`, {
      id: row.id,
    });

    const ticket = crypto.randomBytes(24).toString('hex');
    const ticketHash = hashOtp(ticket);
    const expiresAt = new Date(
      Date.now() + config.otp.ticketTtlSeconds * 1000
    );
    await query(
      `INSERT INTO otp_tickets (phone, purpose, ticket_hash, expires_at)
       VALUES (:phone, :purpose, :ticketHash, :expiresAt)`,
      { phone, purpose: body.purpose, ticketHash, expiresAt }
    );

    res.json({
      ok: true,
      otpTicket: ticket,
      expiresIn: config.otp.ticketTtlSeconds,
      next: body.purpose === 'signup' ? 'set_password' : 'reset_password',
    });
  } catch (err) {
    next(err);
  }
});

async function consumeTicket(phone, purpose, ticket) {
  const ticketHash = hashOtp(ticket);
  const rows = await query(
    `SELECT id, expires_at, consumed FROM otp_tickets
     WHERE phone = :phone AND purpose = :purpose AND ticket_hash = :ticketHash
     ORDER BY id DESC LIMIT 1`,
    { phone, purpose, ticketHash }
  );
  const row = rows[0];
  if (!row || row.consumed || new Date(row.expires_at).getTime() < Date.now()) {
    return null;
  }
  await query(`UPDATE otp_tickets SET consumed = 1 WHERE id = :id`, {
    id: row.id,
  });
  return row;
}

/** Naya user: OTP ticket ke baad password (+ name) set → login */
router.post('/set-password', async (req, res, next) => {
  try {
    const body = z
      .object({
        phone: z.string().optional(),
        mobile: z.string().optional(),
        otpTicket: z.string().min(10),
        password: z.string().min(4).max(72),
        name: z.string().min(1).max(120).optional(),
      })
      .parse(req.body);
    const phone = normalizePhone(body.phone || body.mobile);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }

    if (!(await assertRegistrationOpen(res))) return;

    const ticket = await consumeTicket(phone, 'signup', body.otpTicket);
    if (!ticket) {
      return res.status(400).json({ ok: false, error: 'INVALID_TICKET' });
    }

    const existing = await query(
      `SELECT id FROM users WHERE phone = :phone OR login_id = :phone LIMIT 1`,
      { phone }
    );
    if (existing[0]) {
      return res.status(409).json({ ok: false, error: 'ALREADY_REGISTERED' });
    }

    const hash = await bcrypt.hash(body.password, 10);
    const name = (body.name || `Player ${phone.slice(-4)}`).trim();
    const settings = await getAppSettings();
    const userStatus = settings.autoApprove ? 'active' : 'blocked';

    const result = await query(
      `INSERT INTO users (login_id, phone, password_hash, name, role, status)
       VALUES (:loginId, :phone, :hash, :name, 'player', :status)`,
      { loginId: phone, phone, hash, name, status: userStatus }
    );
    const userId = result.insertId;
    if (userStatus !== 'active') {
      await markPending(userId);
    }
    await creditWelcomeBonus(userId);

    const user = {
      id: userId,
      login_id: phone,
      phone,
      name,
      role: 'player',
    };
    const tokens = await issueTokens(user, req);
    res.status(201).json({ ok: true, user: publicUser(user), ...tokens });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      err.status = 409;
      err.code = 'ALREADY_REGISTERED';
    }
    next(err);
  }
});

/** Existing user: password login (no OTP) */
router.post('/login-password', async (req, res, next) => {
  try {
    const body = z
      .object({
        phone: z.string().optional(),
        mobile: z.string().optional(),
        loginId: z.string().optional(),
        password: z.string().min(1),
      })
      .parse(req.body);
    const phone = normalizePhone(body.phone || body.mobile || body.loginId);
    const loginId = (body.loginId || phone || '').trim().toLowerCase();
    if (!loginId) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }

    await ensureAccountAccessSchema();
    const rows = await query(
      `SELECT id, login_id, phone, password_hash, name, role, status,
              block_kind AS blockKind
       FROM users
       WHERE login_id = :loginId OR phone = :phone
       LIMIT 1`,
      { loginId, phone: phone || loginId }
    );
    const user = rows[0];
    if (!user) {
      return res.status(401).json({ ok: false, error: 'INVALID_CREDENTIALS' });
    }
    const denial = accessDenial(user);
    if (denial) {
      return res.status(denial.status).json(denial.body);
    }
    const ok = await bcrypt.compare(body.password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ ok: false, error: 'INVALID_CREDENTIALS' });
    }
    const tokens = await issueTokens(user, req);
    res.json({ ok: true, user: publicUser(user), ...tokens });
  } catch (err) {
    next(err);
  }
});

/** Forgot: OTP ticket ke baad naya password */
router.post('/reset-password', async (req, res, next) => {
  try {
    const body = z
      .object({
        phone: z.string().optional(),
        mobile: z.string().optional(),
        otpTicket: z.string().min(10),
        password: z.string().min(4).max(72),
      })
      .parse(req.body);
    const phone = normalizePhone(body.phone || body.mobile);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'INVALID_PHONE' });
    }

    const ticket = await consumeTicket(phone, 'forgot', body.otpTicket);
    if (!ticket) {
      return res.status(400).json({ ok: false, error: 'INVALID_TICKET' });
    }

    const rows = await query(
      `SELECT id, login_id, phone, name, role, status
       FROM users WHERE phone = :phone OR login_id = :phone LIMIT 1`,
      { phone }
    );
    const user = rows[0];
    if (!user || user.status !== 'active') {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }

    const hash = await bcrypt.hash(body.password, 10);
    await query(`UPDATE users SET password_hash = :hash WHERE id = :id`, {
      hash,
      id: user.id,
    });
    await query(`DELETE FROM refresh_tokens WHERE user_id = :id`, {
      id: user.id,
    });

    const tokens = await issueTokens(user, req);
    res.json({ ok: true, user: publicUser(user), ...tokens });
  } catch (err) {
    next(err);
  }
});

/** Legacy login (admin/provider/player) — kept for provider app */
router.post('/login', async (req, res, next) => {
  try {
    const body = z
      .object({ loginId: z.string().min(1), password: z.string().min(1) })
      .parse(req.body);
    const id = body.loginId.trim().toLowerCase();
    const phone = normalizePhone(id);
    await ensureAccountAccessSchema();
    const rows = await query(
      `SELECT id, login_id, phone, password_hash, name, role, status,
              block_kind AS blockKind
       FROM users WHERE login_id = :id OR phone = :phone LIMIT 1`,
      { id, phone: phone || id }
    );
    const user = rows[0];
    if (!user) {
      return res.status(401).json({ ok: false, error: 'INVALID_CREDENTIALS' });
    }
    const denial = accessDenial(user);
    if (denial) {
      return res.status(denial.status).json(denial.body);
    }
    if (user.status !== 'active') {
      return res.status(401).json({ ok: false, error: 'INVALID_CREDENTIALS' });
    }
    const ok = await bcrypt.compare(body.password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ ok: false, error: 'INVALID_CREDENTIALS' });
    }
    const tokens = await issueTokens(user, req);
    const profile =
      user.role === 'admin'
        ? await enrichAdminUser(user)
        : publicUser(user);
    res.json({ ok: true, user: profile, ...tokens });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', async (req, res, next) => {
  try {
    const refreshToken = req.body.refreshToken;
    if (!refreshToken) {
      return res.status(400).json({ ok: false, error: 'MISSING_TOKEN' });
    }
    const jwt = require('jsonwebtoken');
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, config.jwt.refreshSecret);
    } catch (err) {
      // A genuine but expired token may still learn that its account is gone.
      if (err?.name === 'TokenExpiredError') {
        const old = jwt.verify(refreshToken, config.jwt.refreshSecret, {
          ignoreExpiration: true,
        });
        if (old.role === 'player' && !(await loadUserAccess(old.sub))) {
          const gone = deletedDenial();
          return res.status(gone.status).json(gone.body);
        }
      }
      return res.status(401).json({ ok: false, error: 'INVALID_TOKEN' });
    }
    const tokenHash = crypto
      .createHash('sha256')
      .update(refreshToken)
      .digest('hex');
    const rows = await query(
      `SELECT id FROM refresh_tokens
       WHERE token_hash = :tokenHash AND user_id = :userId AND expires_at > NOW()
       LIMIT 1`,
      { tokenHash, userId: decoded.sub }
    );
    if (!rows[0]) {
      // Deleting an account removes its refresh tokens along with it.
      if (decoded.role === 'player' && !(await loadUserAccess(decoded.sub))) {
        const gone = deletedDenial();
        return res.status(gone.status).json(gone.body);
      }
      if (decoded.role === 'player') {
        const session = await loadPlayerSession(decoded.sub);
        if (sessionMismatch(session, decoded, deviceIdFromReq(req))) {
          const replaced = sessionReplacedDenial();
          return res.status(replaced.status).json(replaced.body);
        }
      }
      return res.status(401).json({ ok: false, error: 'INVALID_TOKEN' });
    }
    await ensureAccountAccessSchema();
    const users = await query(
      `SELECT id, login_id, name, role, phone, status, block_kind AS blockKind
       FROM users WHERE id = :id LIMIT 1`,
      { id: decoded.sub }
    );
    const user = users[0];
    if (!user && decoded.role !== 'player') {
      return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
    }
    const denial = user ? accessDenial(user) : deletedDenial();
    if (denial) {
      return res.status(denial.status).json(denial.body);
    }
    const accessPayload = {
      sub: user.id,
      role: user.role,
      loginId: user.login_id,
    };
    if (user.role === 'player') {
      const session = await loadPlayerSession(user.id);
      if (sessionMismatch(session, decoded, deviceIdFromReq(req))) {
        const replaced = sessionReplacedDenial();
        return res.status(replaced.status).json(replaced.body);
      }
      accessPayload.sv = Number(session?.sessionVersion || 0);
    }
    const accessToken = signAccess(accessPayload);
    res.json({ ok: true, accessToken });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', requireAuthAllowBlocked, async (req, res, next) => {
  try {
    const refreshToken = req.body.refreshToken;
    if (refreshToken) {
      const tokenHash = crypto
        .createHash('sha256')
        .update(refreshToken)
        .digest('hex');
      await query(`DELETE FROM refresh_tokens WHERE token_hash = :tokenHash`, {
        tokenHash,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT id, login_id, name, role, phone, status,
              COALESCE(is_superadmin, 0) AS is_superadmin
       FROM users WHERE id = :id LIMIT 1`,
      { id: req.user.id }
    );
    if (!rows[0]) {
      return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    }
    const user =
      rows[0].role === 'admin'
        ? await enrichAdminUser(rows[0])
        : {
            id: rows[0].id,
            loginId: rows[0].login_id,
            name: rows[0].name,
            role: rows[0].role,
            phone: rows[0].phone,
            status: rows[0].status,
          };
    res.json({ ok: true, user });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
