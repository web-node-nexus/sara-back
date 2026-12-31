const express = require('express');
const { z } = require('zod');
const { requireAuth, requireRole } = require('../../middleware/auth');
const {
  listAdminOfflineDeposits,
  approveOfflineDeposit,
  rejectOfflineDeposit,
} = require('../../services/offlineDeposits');

const router = express.Router();

router.get('/', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const status = String(req.query.status || 'pending');
    const q = String(req.query.q || '');
    const items = await listAdminOfflineDeposits({ status, q });
    res.json({ ok: true, items });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/approve',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const body = z
        .object({ remark: z.string().max(255).optional() })
        .parse(req.body || {});
      const out = await approveOfflineDeposit({
        id,
        adminId: req.user.id,
        remark: body.remark,
      });
      res.json({
        ok: true,
        ...out,
        message: 'Manual UPI deposit approved and wallet credited',
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/reject',
  requireAuth,
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const body = z
        .object({ remark: z.string().max(255).optional() })
        .parse(req.body || {});
      const out = await rejectOfflineDeposit({
        id,
        adminId: req.user.id,
        remark: body.remark,
      });
      res.json({
        ok: true,
        ...out,
        message: 'Manual UPI deposit rejected',
      });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
