const express = require('express');
const { z } = require('zod');
const { withTransaction } = require('../../config/db');
const { requireAuth } = require('../../middleware/auth');
const { ensureDeviceSchema } = require('../../services/deviceSchema');

const router = express.Router();

/**
 * Only one device per account rings: the one that logged in last. Login calls
 * /claim, logout calls /release. Other devices keep their token row but
 * inactive, so they stay silent until they log in again. Builds without a
 * device id keep the old behaviour while no device has claimed the account.
 */

const deviceIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid device id');

/** Register or refresh the FCM token for the logged-in user. */
router.post('/register', requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        token: z.string().min(10).max(512),
        platform: z.enum(['ios', 'android', 'web']).default('android'),
        /** Build renders its own full-screen call UI from data-only pushes. */
        callUi: z.boolean().optional(),
        deviceId: deviceIdSchema.optional(),
      })
      .parse(req.body);

    await ensureDeviceSchema();
    const userId = req.user.id;
    const deviceId = body.deviceId || null;
    const callUi = body.callUi === true && body.platform === 'android' ? 1 : 0;

    const primary = await withTransaction(async (conn) => {
      const [users] = await conn.execute(
        `SELECT primary_device_id AS primaryDeviceId FROM users WHERE id = ? FOR UPDATE`,
        [userId]
      );
      const current = users[0]?.primaryDeviceId || null;

      // An unclaimed account is taken by the first device that shows up with an id.
      let isPrimary = !current || (!!deviceId && current === deviceId);
      if (!current && deviceId) {
        await conn.execute(`UPDATE users SET primary_device_id = ? WHERE id = ?`, [
          deviceId,
          userId,
        ]);
      }
      if (!deviceId && current) isPrimary = false;

      // Upsert: a token moves with whoever is logged in on that phone.
      await conn.execute(
        `INSERT INTO device_tokens (user_id, token, platform, is_active, call_ui, device_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           user_id = VALUES(user_id),
           platform = VALUES(platform),
           call_ui = VALUES(call_ui),
           device_id = VALUES(device_id),
           is_active = VALUES(is_active),
           updated_at = CURRENT_TIMESTAMP`,
        [userId, body.token, body.platform, isPrimary ? 1 : 0, callUi, deviceId]
      );

      if (isPrimary && deviceId) {
        await conn.execute(
          `UPDATE device_tokens SET is_active = 0
           WHERE user_id = ? AND token <> ? AND is_active = 1`,
          [userId, body.token]
        );
      }
      return isPrimary;
    });

    res.json({ ok: true, primary });
  } catch (err) {
    next(err);
  }
});

/** Fresh login on this device: it becomes the only one that rings. */
router.post('/claim', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({ deviceId: deviceIdSchema }).parse(req.body);
    await ensureDeviceSchema();
    const userId = req.user.id;
    await withTransaction(async (conn) => {
      await conn.execute(`SELECT id FROM users WHERE id = ? FOR UPDATE`, [userId]);
      await conn.execute(`UPDATE users SET primary_device_id = ? WHERE id = ?`, [
        body.deviceId,
        userId,
      ]);
      await conn.execute(
        `UPDATE device_tokens SET is_active = 0
         WHERE user_id = ? AND is_active = 1
           AND (device_id IS NULL OR device_id <> ?)`,
        [userId, body.deviceId]
      );
      await conn.execute(
        `UPDATE device_tokens SET is_active = 1
         WHERE user_id = ? AND device_id = ?`,
        [userId, body.deviceId]
      );
    });
    res.json({ ok: true, primary: true });
  } catch (err) {
    next(err);
  }
});

/** Logout: give up the ringing slot so the next device that opens the app takes it. */
router.post('/release', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({ deviceId: deviceIdSchema }).parse(req.body);
    await ensureDeviceSchema();
    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE device_tokens SET is_active = 0 WHERE user_id = ? AND device_id = ?`,
        [req.user.id, body.deviceId]
      );
      await conn.execute(
        `UPDATE users SET primary_device_id = NULL
         WHERE id = ? AND primary_device_id = ?`,
        [req.user.id, body.deviceId]
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Unregister a device token. */
router.post('/unregister', requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({ token: z.string().min(10).max(512) })
      .parse(req.body);

    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE device_tokens SET is_active = 0 WHERE user_id = ? AND token = ?`,
        [req.user.id, body.token]
      );
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
